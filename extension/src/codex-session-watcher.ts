/**
 * Watches Codex rollout JSONL files at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *
 * Codex writes one JSONL file per session. Each file begins with a session_meta
 * record carrying the cwd, from which we match against the active VS Code
 * workspace. Codex appends resumed turns to the original dated file. Discovery
 * checks recent directories immediately and older dates in the background.
 *
 * No SQLite dependency — the canonical source is the filesystem. Respects
 * CODEX_HOME for non-default installs.
 */

import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { AgentEvent, SessionInfo } from './protocol'
import {
  ACTIVE_SESSION_AGE_S, INACTIVITY_TIMEOUT_MS, ORCHESTRATOR_NAME,
  POLL_FALLBACK_MS, SCAN_INTERVAL_MS, SESSION_ID_DISPLAY,
} from './constants'
import { createLogger } from './logger'
import {
  CodexRolloutParser, CodexRolloutState, createCodexRolloutState,
} from './codex-rollout-parser'
import type { AgentSessionWatcher, SessionLifecycleEvent } from './session-runtime'
import { TypedEventEmitter } from './typed-event-emitter'

const log = createLogger('CodexSessionWatcher')

/** The parser closes the orchestrator at every turn end. The session goes on
 *  (the next turn resumes it), so until the tab has ended show the turn end
 *  as idle, as Claude's runtime does with its per-turn Stop. Shown as
 *  complete, the panel fades the agent out and finishes its children. */
function turnEndAsIdle(event: AgentEvent, sessionEnded: boolean): AgentEvent {
  if (sessionEnded || event.type !== 'agent_complete' || !event.payload?.sessionEnd) return event
  if (event.payload.name !== ORCHESTRATOR_NAME) return event
  return { ...event, type: 'agent_idle', payload: { name: ORCHESTRATOR_NAME } }
}

/** Number of past YYYY/MM/DD directories to scan during discovery.
 *  3 covers sessions near midnight + timezone-drift. */
const SCAN_DAYS = 3
const HISTORY_SCAN_INTERVAL_MS = 60_000

/** Extract the session UUID from a rollout filename.
 *  Filenames look like: rollout-2026-04-22T09-15-00-{uuid}.jsonl */
const SESSION_ID_FROM_FILENAME = /rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl$/

interface WatchedCodexSession {
  sessionId: string
  filePath: string
  fileWatcher: fs.FSWatcher | null
  pollTimer: NodeJS.Timeout | null
  inactivityTimer: NodeJS.Timeout | null
  /** Ends the tab once the rollout has been quiet for the idle timeout. */
  endTimer: NodeJS.Timeout | null
  /** The tab's lifecycle, which is separate from the parser's turn state: a
   *  finished turn must not end the tab, or every turn would re-announce it
   *  and pull the panel away from the session the user is watching. */
  ended: boolean
  fileSize: number
  observedSize: number
  sessionStartTime: number
  lastActivityTime: number
  sessionDetected: boolean
  label: string
  rolloutState: CodexRolloutState
  parser: CodexRolloutParser
}

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

function sessionsRoot(): string {
  return path.join(codexHome(), 'sessions')
}

/** Consume complete JSONL records within a fixed byte range. Keep incomplete
 *  records on disk so a split UTF-8 character survives both polling and replay. */
function readRollout(file: string, start: number, end: number, consume: (line: string) => void): number {
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(64 * 1024)
    let parts: Buffer[] = []
    let committed = start
    for (let offset = start; offset < end;) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset)
      if (!n) break
      const chunk = buffer.subarray(0, n)
      let index = 0
      for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, index)) {
        const segment = chunk.subarray(index, nl)
        const line = parts.length ? Buffer.concat([...parts, segment]) : segment
        consume(line.toString('utf8'))
        parts = []
        index = nl + 1
        committed = offset + index
      }
      if (index < n) parts.push(Buffer.from(chunk.subarray(index)))
      offset += n
    }
    return committed
  } finally { fs.closeSync(fd) }
}

/** Windows can defer mtime updates until Codex closes its writer. The JSONL
 *  envelope puts the timestamp first, even when a tool result spans megabytes. */
function latestRolloutTimestamp(file: string, size: number): number {
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(16 * 1024)
    let suffix = ''
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - buffer.length)
      const n = fs.readSync(fd, buffer, 0, end - start, start)
      const lines = (buffer.toString('utf8', 0, n) + suffix).split('\n')
      for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
        const match = /^\s*\{\s*"timestamp"\s*:\s*"([^"]+)"/.exec(lines[i])
        const time = match ? Date.parse(match[1]) : NaN
        if (Number.isFinite(time)) return time
      }
      suffix = lines[0].slice(0, 128)
      end = start
    }
    return 0
  } finally { fs.closeSync(fd) }
}

/** Walk the past SCAN_DAYS of sessions/YYYY/MM/DD directories relative to `now`.
 *  Codex's CLI partitioning can use either local or UTC dates depending on the
 *  platform; yield both to be safe. The 3-day window + dedup-via-Set makes this
 *  trivially cheap. */
function recentSessionDirs(root: string, now: Date): string[] {
  const seen = new Set<string>()
  for (let i = 0; i < SCAN_DAYS; i++) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000)
    for (const [y, m, day] of [
      [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()],
      [d.getFullYear(), d.getMonth() + 1, d.getDate()],
    ]) {
      const dir = path.join(root,
        String(y),
        String(m).padStart(2, '0'),
        String(day).padStart(2, '0'))
      if (!seen.has(dir)) seen.add(dir)
    }
  }
  return Array.from(seen)
}

/** Read the root session's cwd. Spawned threads are represented in the parent
 *  rollout and must not also appear as independent orchestrator tabs.
 *
 *  UTF-8 safety: `\n` is 0x0a, which never appears as a continuation byte in
 *  a multi-byte UTF-8 sequence (continuation bytes are 0x80–0xBF), so slicing
 *  at the byte-indexed newline is guaranteed to land on a character boundary.
 *
 *  session_meta is typically well under 4KB, but base_instructions (which
 *  newer Codex versions embed in full, including AGENTS.md content) can push
 *  it far larger — keep reading in chunks until the first newline, up to a
 *  1MB cap. Past the cap we give up: JSON.parse fails on the truncated object
 *  and we return null rather than emit a corrupted cwd. */
function readRootSessionCwd(filePath: string): string | null {
  const CHUNK_SIZE = 65536
  const MAX_FIRST_LINE = 1048576
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const chunks: Buffer[] = []
      let total = 0
      let end = -1
      while (total < MAX_FIRST_LINE) {
        const buf = Buffer.alloc(CHUNK_SIZE)
        const read = fs.readSync(fd, buf, 0, buf.length, total)
        if (read <= 0) break
        const filled = buf.subarray(0, read)
        // indexOf bounded to the filled portion — unwritten bytes are zero and
        // would never match 0x0a, but an explicit end offset makes this obvious.
        const newlineAt = filled.indexOf(0x0a)
        chunks.push(filled)
        total += read
        if (newlineAt >= 0) { end = total - read + newlineAt; break }
      }
      const data = Buffer.concat(chunks)
      const line = data.subarray(0, end >= 0 ? end : data.length).toString('utf-8')
      const parsed = JSON.parse(line) as { type?: string; payload?: { cwd?: string; source?: string | { subagent?: unknown } } }
      if (parsed.type !== 'session_meta') return null
      const source = parsed.payload?.source
      if (source && typeof source === 'object' && 'subagent' in source) return null
      return typeof parsed.payload?.cwd === 'string' ? parsed.payload.cwd : null
    } finally { fs.closeSync(fd) }
  } catch { return null }
}

// ─── Watcher ───────────────────────────────────────────────────────────────

export class CodexSessionWatcher implements AgentSessionWatcher {
  private dirWatchers = new Map<string, fs.FSWatcher>()
  private rootWatcher: fs.FSWatcher | null = null
  private historyTimer: NodeJS.Timeout | null = null
  private disposed = false
  private sessions = new Map<string, WatchedCodexSession>()
  private examined = new Map<string, { size: number; mtimeMs: number }>()
  private workspacePath: string | null = null
  private scanInterval: NodeJS.Timeout | null = null
  /** One-shot flag so the cwd-mismatch hint is logged at most once per process. */
  private cwdMismatchWarned = false
  /** Applied on top of the workspace match. A rollout it rejects is looked at
   *  again on every scan. */
  private sessionFilter: ((sessionId: string) => boolean) | null = null
  /** Active rollouts of this workspace the filter rejected: session id → file. */
  private rejected = new Map<string, string>()
  /** The rejected ids last reported through onHiddenSessionsChange. */
  private reportedHidden = ''
  /** While a scan runs, changes to the rejected set are reported once at its end. */
  private scanDepth = 0

  private readonly _onEvent = new TypedEventEmitter<AgentEvent>()
  private readonly _onSessionDetected = new TypedEventEmitter<string>()
  private readonly _onSessionLifecycle = new TypedEventEmitter<SessionLifecycleEvent>()
  private readonly _onHiddenSessionsChange = new TypedEventEmitter<void>()

  readonly onEvent = this._onEvent.event
  readonly onSessionDetected = this._onSessionDetected.event
  readonly onSessionLifecycle = this._onSessionLifecycle.event
  /** hiddenSessionIds() changed: a rollout was rejected, aged out or attached. */
  readonly onHiddenSessionsChange = this._onHiddenSessionsChange.event

  /** Workspace path used as a cwd filter — Codex sessions are attached only if
   *  their session_meta.cwd matches this path (or is under it). Pass null/undefined
   *  to attach to any Codex session (useful when no workspace is open). */
  constructor(
    private readonly workspace?: string | null,
    private readonly root = sessionsRoot(),
    private readonly inactivityMs = INACTIVITY_TIMEOUT_MS,
  ) {}

  isActive(): boolean {
    for (const s of this.sessions.values()) {
      if (s.sessionDetected && !s.ended) return true
    }
    return false
  }

  isSessionActive(sessionId: string): boolean {
    const s = this.sessions.get(sessionId)
    return !!s && s.sessionDetected && !s.ended
  }

  getActiveSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).map(s => ({
      id: s.sessionId,
      label: s.label,
      status: s.ended ? 'completed' : 'active',
      startTime: s.sessionStartTime,
      lastActivityTime: s.lastActivityTime,
    }))
  }

  replaySessionStart(sessionIds?: string[], emit: (event: AgentEvent) => void = e => this._onEvent.fire(e)): void {
    for (const [id, session] of this.sessions) {
      if (!session.sessionDetected) continue
      if (sessionIds && !sessionIds.includes(id)) continue
      // Read only the observed prefix. A concurrent append belongs to the live
      // tailer. Replaying must never advance its offsets, call maps or timers.
      const state = createCodexRolloutState()
      const parser = new CodexRolloutParser({
        emit: event => emit(turnEndAsIdle({ ...event, sessionId: id }, session.ended)),
        elapsed: () => Math.max(0, (session.lastActivityTime - session.sessionStartTime) / 1000),
      }, session.sessionStartTime)
      try {
        readRollout(session.filePath, 0, session.fileSize, line => parser.processLine(line, state))
        if (session.rolloutState.completed) parser.complete(state)
      } catch (err) { log.warn('Could not replay Codex session:', err) }
    }
  }

  /** Only attach sessions the filter accepts. Set before start(): attached
   *  sessions are kept until they end. */
  setSessionFilter(filter: (sessionId: string) => boolean): void {
    this.sessionFilter = filter
  }

  /** Look for sessions now, e.g. after the filter starts accepting one.
   *  Rejected rollouts are re-inspected too: an older one resumed may sit
   *  outside the recent directories a scan covers. */
  rescan(): void {
    if (this.disposed) return
    this.scanDepth++
    try {
      const rejected = [...this.rejected.values()]
      this.rejected.clear()
      for (const file of rejected) this.inspectRollout(file)
      this.scanForSessions()
    } finally { this.scanDepth-- }
    this.reportHidden()
  }

  private reportHidden(): void {
    if (this.scanDepth > 0 || this.disposed) return
    const ids = [...this.rejected.keys()].sort().join(',')
    if (ids === this.reportedHidden) return
    this.reportedHidden = ids
    this._onHiddenSessionsChange.fire()
  }

  /** Active sessions of this workspace the filter rejected. */
  hiddenSessionIds(): string[] {
    return [...this.rejected.keys()]
  }

  start(): void {
    if (this.workspace) {
      this.workspacePath = this.resolvePath(this.workspace)
    }

    this.watchRoot()
    this.scanForSessions()
    this.scanInterval = setInterval(() => this.scanForSessions(), SCAN_INTERVAL_MS)
    void this.scanOlderSessions()
    log.info(`Watching ${this.root} for workspace ${this.workspacePath ?? '<any>'}`)
  }

  private watchRoot(): void {
    try {
      this.rootWatcher = fs.watch(this.root, { recursive: true }, (_event, name) => {
        if (name && /^\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-[^\\/]+\.jsonl$/.test(name)) {
          this.inspectRollout(path.join(this.root, name))
        }
      })
      this.rootWatcher.on('error', err => {
        log.debug('Root directory watch stopped:', err)
        this.rootWatcher?.close()
        this.rootWatcher = null
      })
    } catch (err) { log.debug('Recursive watch unavailable:', err) }
  }

  private watchDay(dir: string): void {
    if (this.rootWatcher || this.dirWatchers.has(dir)) return
    try {
      const watcher = fs.watch(dir, (_event, name) => {
        if (name) this.inspectRollout(path.join(dir, name))
      })
      watcher.on('error', () => { watcher.close(); this.dirWatchers.delete(dir) })
      this.dirWatchers.set(dir, watcher)
    } catch (err) { log.debug('Day directory watch unavailable:', dir, err) }
  }

  private scanForSessions(): void {
    let skippedByCwd = 0
    this.scanDepth++
    try {
      for (const dir of recentSessionDirs(this.root, new Date())) {
        let entries: string[]
        try { entries = fs.readdirSync(dir) } catch { continue }
        this.watchDay(dir)
        for (const name of entries) {
          if (this.inspectRollout(path.join(dir, name)) === 'other-workspace') skippedByCwd++
        }
      }
    } finally { this.scanDepth-- }
    this.reportHidden()

    // Recent Codex activity exists but none of it belongs to this workspace —
    // the #1 reason users see no Codex events. Say so once, loudly enough to
    // survive the standalone app's default log level.
    if (skippedByCwd > 0 && this.sessions.size === 0 && !this.cwdMismatchWarned) {
      this.cwdMismatchWarned = true
      log.warn(
        `Found ${skippedByCwd} recent Codex session(s) in other workspaces. Watching ${this.workspacePath}. ` +
        `Codex sessions are only shown for the current workspace — launch the visualizer from the ` +
        `directory where Codex runs (or open that folder in VS Code).`,
      )
    }
  }

  /** A fresh start can miss a resume notification that already happened.
   *  Walk only YYYY/MM/DD partitions. Async directory iteration also yields
   *  between batches so a large history doesn't block the extension host. */
  private async scanOlderSessions(): Promise<void> {
    const recent = new Set(recentSessionDirs(this.root, new Date()))
    const visit = async (dir: string, depth: number): Promise<void> => {
      if (this.disposed || recent.has(dir)) return
      try {
        const entries = await fs.promises.opendir(dir)
        if (depth === 3 && !this.disposed) this.watchDay(dir)
        for await (const entry of entries) {
          if (this.disposed) return
          const file = path.join(dir, entry.name)
          if (depth === 3) {
            if (entry.isFile()) this.inspectRollout(file)
          } else if (entry.isDirectory() && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
            await visit(file, depth + 1)
          }
        }
      } catch (err) { log.debug('Cannot scan session directory:', dir, err) }
    }
    await visit(this.root, 0)
    if (!this.disposed) this.historyTimer = setTimeout(() => void this.scanOlderSessions(), HISTORY_SCAN_INTERVAL_MS)
  }

  private inspectRollout(filePath: string): 'other-workspace' | void {
    const name = path.basename(filePath)
    if (this.disposed || !name.startsWith('rollout-') || !name.endsWith('.jsonl')) return
    const sessionId = this.sessionIdFor(filePath)
    if (this.sessions.has(sessionId)) return

    let stat: fs.Stats
    try { stat = fs.statSync(filePath) } catch {
      this.examined.delete(filePath)
      if (this.rejected.delete(sessionId)) this.reportHidden()
      return
    }
    if (!stat.isFile() || !stat.size) return
    const previous = this.examined.get(filePath)
    if (previous?.size === stat.size && previous.mtimeMs === stat.mtimeMs) return
    this.examined.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs })

    const now = Date.now()
    const cutoff = now - ACTIVE_SESSION_AGE_S * 1000
    let lastActivity = previous && stat.size > previous.size ? now : stat.mtimeMs
    const cwd = readRootSessionCwd(filePath)
    if (!cwd) return
    if (this.workspacePath && !this.pathMatchesWorkspace(this.resolvePath(cwd))) {
      if (lastActivity >= cutoff) return 'other-workspace'
      return
    }
    if (lastActivity < cutoff) {
      try { lastActivity = Math.max(lastActivity, latestRolloutTimestamp(filePath, stat.size)) }
      catch { this.examined.delete(filePath); return }
      if (lastActivity < cutoff) {
        if (this.rejected.delete(sessionId)) this.reportHidden()
        return
      }
    }
    this.examined.delete(filePath)
    if (this.sessionFilter && !this.sessionFilter(sessionId)) {
      this.rejected.set(sessionId, filePath)
      this.reportHidden()
      return
    }
    const wasRejected = this.rejected.delete(sessionId)
    this.attachSession(filePath, stat, lastActivity)
    if (wasRejected) this.reportHidden()
  }

  private sessionIdFor(filePath: string): string {
    const m = path.basename(filePath).match(SESSION_ID_FROM_FILENAME)
    return m ? m[1] : path.basename(filePath, '.jsonl')
  }

  private resolvePath(p: string): string {
    try { return fs.realpathSync.native(p) } catch { return path.normalize(p) }
  }

  /** path.relative respects Windows drive letters and filesystem roots. On
   *  macOS the actual volume determines whether alternate spellings match. */
  private pathMatchesWorkspace(p: string): boolean {
    if (!this.workspacePath) return true
    const relative = path.relative(this.workspacePath, p)
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return true
    if (process.platform !== 'darwin') return false
    const parts = this.workspacePath.split(path.sep)
    const ancestor = p.split(path.sep).slice(0, parts.length).join(path.sep)
    if (ancestor.normalize().toLowerCase() !== this.workspacePath.normalize().toLowerCase()) return false
    try {
      const workspace = fs.statSync(this.workspacePath, { bigint: true })
      const candidate = fs.statSync(ancestor, { bigint: true })
      return workspace.dev === candidate.dev && workspace.ino === candidate.ino
    } catch { return false }
  }

  private attachSession(filePath: string, stat: fs.Stats, lastActivity: number): void {
    const sessionId = this.sessionIdFor(filePath)
    const label = `Codex ${sessionId.slice(0, SESSION_ID_DISPLAY)}`
    const startTime = stat.birthtimeMs || stat.mtimeMs

    // Build the parser once per session so the delegate closures capture the
    // right session reference and re-emission is stateless on this side.
    const parser = new CodexRolloutParser({
      emit: (event) => this._onEvent.fire(turnEndAsIdle({ ...event, sessionId }, session.ended)),
      elapsed: () => {
        const s = this.sessions.get(sessionId)
        return s ? (Date.now() - s.sessionStartTime) / 1000 : 0
      },
      setLabel: (newLabel) => {
        const s = this.sessions.get(sessionId)
        if (!s || !s.label.startsWith('Codex ')) return // only replace auto-label
        s.label = newLabel
        this._onSessionLifecycle.fire({ type: 'updated', sessionId, label: newLabel })
      },
      // Turn boundaries. Like the Claude watcher, the tab is announced once on
      // attach, ended after the idle timeout, and re-announced only when an
      // ended session resumes.
      setActive: active => {
        if (!active) { this.scheduleEnd(session); return }
        if (session.endTimer) { clearTimeout(session.endTimer); session.endTimer = null }
        if (!session.ended) return
        session.ended = false
        this._onSessionLifecycle.fire({ type: 'started', sessionId, label: session.label })
      },
    }, startTime)

    const session: WatchedCodexSession = {
      sessionId,
      filePath,
      fileWatcher: null,
      pollTimer: null,
      inactivityTimer: null,
      endTimer: null,
      ended: false,
      fileSize: 0,
      observedSize: 0,
      sessionStartTime: startTime,
      lastActivityTime: lastActivity,
      sessionDetected: false,
      label,
      rolloutState: createCodexRolloutState(),
      parser,
    }
    this.sessions.set(sessionId, session)

    session.sessionDetected = true
    this._onSessionDetected.fire(sessionId)
    this._onSessionLifecycle.fire({ type: 'started', sessionId, label })
    this.readNewLines(sessionId)

    try {
      session.fileWatcher = fs.watch(filePath, () => this.readNewLines(sessionId))
      session.fileWatcher.on('error', err => {
        log.debug('File watch stopped, continuing to poll:', err)
        session.fileWatcher?.close()
        session.fileWatcher = null
      })
    } catch (err) { log.debug('File watch failed:', filePath, err) }

    // fs.watch on macOS sometimes silently stops after long idle — poll as backup.
    session.pollTimer = setInterval(() => this.readNewLines(sessionId), POLL_FALLBACK_MS)

    log.info(`Attached to session ${sessionId.slice(0, SESSION_ID_DISPLAY)} at ${filePath}`)
  }

  private readNewLines(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return

    try {
      const { size } = fs.statSync(session.filePath)
      if (size === session.observedSize) return
      const start = size < session.observedSize ? 0 : session.fileSize
      session.fileSize = readRollout(session.filePath, start, size, line => {
        try { session.parser.processLine(line, session.rolloutState) }
        catch (err) { log.debug('Parser threw on line:', err) }
      })
      session.observedSize = size
      if (session.fileSize === start) return
      if (start > 0) session.lastActivityTime = Date.now()
    } catch (err) { log.debug('Could not read rollout:', err); return }

    if (session.inactivityTimer) clearTimeout(session.inactivityTimer)
    if (!session.rolloutState.completed) this.resetInactivityTimer(sessionId)
  }

  private resetInactivityTimer(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return
    session.inactivityTimer = setTimeout(() => {
      session.parser.complete(session.rolloutState)
      // Already idle for the full timeout: end now rather than wait again.
      this.endSession(session)
    }, this.inactivityMs)
  }

  private scheduleEnd(session: WatchedCodexSession): void {
    if (session.endTimer) clearTimeout(session.endTimer)
    session.endTimer = setTimeout(() => this.endSession(session), this.inactivityMs)
  }

  private endSession(session: WatchedCodexSession): void {
    if (session.endTimer) { clearTimeout(session.endTimer); session.endTimer = null }
    if (session.ended || this.sessions.get(session.sessionId) !== session) return
    session.ended = true
    this._onSessionLifecycle.fire({ type: 'ended', sessionId: session.sessionId, label: session.label })
  }

  dispose(): void {
    this.disposed = true
    this.rootWatcher?.close()
    if (this.historyTimer) clearTimeout(this.historyTimer)
    if (this.scanInterval) { clearInterval(this.scanInterval) }
    for (const w of this.dirWatchers.values()) w.close()
    this.dirWatchers.clear()
    for (const s of this.sessions.values()) {
      s.fileWatcher?.close()
      if (s.pollTimer) clearInterval(s.pollTimer)
      if (s.inactivityTimer) clearTimeout(s.inactivityTimer)
      if (s.endTimer) clearTimeout(s.endTimer)
    }
    this.sessions.clear()
    this.examined.clear()
    this.rejected.clear()
    this._onEvent.dispose()
    this._onSessionDetected.dispose()
    this._onSessionLifecycle.dispose()
    this._onHiddenSessionsChange.dispose()
  }
}
