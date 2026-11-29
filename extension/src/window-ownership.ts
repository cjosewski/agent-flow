/**
 * Which agent sessions were started from this VS Code window.
 *
 * Folder matching alone shows every Claude Code / Codex session in the
 * workspace folder, including ones run from an external terminal, the Codex
 * desktop app or another VS Code window on the same folder. A session belongs
 * to this window when the process running it descends from one of this
 * window's roots:
 *   - the extension host (process.pid): the Claude Code and Codex VS Code
 *     extensions spawn their agent processes from the same extension host
 *   - the shell of each integrated terminal: the pty host is shared by every
 *     window, so it can't be the root; the terminal shells can
 *
 * Session ↔ process:
 *   - Claude Code writes ~/.claude/sessions/<pid>.json ({ pid, sessionId, … }).
 *     Files of exited processes linger, so only live pids count, and only when
 *     the file's process start matches the live process.
 *   - Codex holds ~/.codex/thread-writer-locks/<threadId>.lock open while a
 *     process writes that thread. The holder is found with the Restart Manager
 *     (Windows), lsof (macOS, and Linux when installed) or /proc/<pid>/fd.
 *     That is costly per lock, so only candidate threads are probed: rollouts
 *     of this workspace the Codex watcher hasn't attached.
 *
 * Strict: until ownership is known ('pending') or when it can't be determined
 * ('unavailable'), nothing is owned, so nothing new is shown. Claude and Codex
 * are judged separately: a failed Codex probe doesn't hide Claude sessions.
 *
 * Kept free of `vscode` so it can be unit tested with a fake platform.
 */

import * as fs from 'fs'
import * as path from 'path'
import { spawn, execFile } from 'child_process'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import { TypedEventEmitter } from './typed-event-emitter'
import type { TypedDisposable } from './typed-event-emitter'
import { createLogger } from './logger'

const log = createLogger('WindowOwnership')

export type OwnershipStatus = 'pending' | 'ok' | 'unavailable'
export type OwnedRuntime = 'claude' | 'codex'

export interface OwnershipState {
  status: OwnershipStatus
  /** Why the status is 'unavailable'. */
  reason?: string
}

export interface ProcessInfo {
  ppid: number
  /** Creation time in ms since the epoch, where the OS tells. */
  start?: number
}

/** What the OS can tell us. Every call may reject; the caller decides what a
 *  failure means. */
export interface OwnershipPlatform extends TypedDisposable {
  /** Every live process. */
  snapshot(): Promise<Map<number, ProcessInfo>>
  /** path → pids that have the file open. Paths nobody holds may be missing. */
  lockHolders(paths: string[]): Promise<Map<string, number[]>>
  /** pid → command line, for the pids that could be read. */
  commandLines(pids: number[]): Promise<Map<number, string>>
}

/** A process tree at one instant. */
export class ProcessSnapshot {
  private readonly memo = new Map<number, boolean>()

  constructor(private readonly procs: Map<number, ProcessInfo>, private readonly roots: ReadonlySet<number>) {}

  isAlive(pid: number): boolean { return this.procs.has(pid) }

  startOf(pid: number): number | undefined { return this.procs.get(pid)?.start }

  /** Whether pid is a root or descends from one. Guards against cycles and
   *  absurd depths: a reused pid can make a parent chain loop. */
  isOwned(pid: number): boolean {
    const chain: number[] = []
    let owned = false
    for (let cur: number | undefined = pid; cur !== undefined && cur > 0 && chain.length < 256;) {
      const known = this.memo.get(cur)
      if (known !== undefined) { owned = known; break }
      if (this.roots.has(cur)) { owned = true; chain.push(cur); break }
      const info = this.procs.get(cur)
      if (!info || chain.includes(cur)) break
      chain.push(cur)
      cur = info.ppid === cur ? undefined : info.ppid
    }
    for (const p of chain) this.memo.set(p, owned)
    return owned
  }
}

export interface WindowOwnershipOptions {
  /** null when this OS is not supported: ownership is then 'unavailable'. */
  platform: OwnershipPlatform | null
  /** Pids of this window's roots: the extension host and its terminal shells.
   *  Read on every refresh, since a terminal's shell can be relaunched. */
  roots: () => Iterable<number> | Promise<Iterable<number>>
  /** ~/.claude/sessions */
  claudeSessionsDir: string
  /** $CODEX_HOME/thread-writer-locks */
  codexLocksDir: string
  /** Codex thread ids worth probing. None: no lock is probed. */
  codexCandidates?: () => Iterable<string>
  intervalMs?: number
}

/** The Codex CLI by default runs its threads in one shared background daemon
 *  (`codex app-server --managed-daemon`) with no tie to the terminal it was
 *  started from. */
const MANAGED_DAEMON = /(^|\s)--managed-daemon(\s|$)/

/** Consecutive failures tolerated while ownership is known before giving up:
 *  one slow helper answer shouldn't flash the "unavailable" warning. */
const TOLERATED_FAILURES = 2

/** How long a candidate thread held by another process keeps its last probe
 *  while that process lives and the lock file is unchanged: a random time in
 *  this range, so the re-probes of many threads spread over many passes. A
 *  lock that changes hands without either is seen at the latest after the
 *  upper bound. */
const REPROBE_FOREIGN_MS: readonly [number, number] = [45_000, 75_000]

/** How long a command line that couldn't be read (an elevated process, say)
 *  stays unknown before it is asked for again. Unknown is never owned. */
const UNKNOWN_COMMAND_LINE_MS = 60_000

/** 100 ns intervals between 1601-01-01 (FILETIME) and 1970-01-01. */
const FILETIME_EPOCH = BigInt('116444736000000000')

/** Whether a sessions/<pid>.json describes the live process with that pid,
 *  not an exited one whose pid was reused. Claude Code records the process
 *  start: `procStart` as a FILETIME on Windows, and `startedAt` (ms), which is
 *  never before the process started. */
function sameProcess(entry: { procStart?: unknown; pidDomain?: unknown; startedAt?: unknown }, start: number | undefined): boolean {
  if (start === undefined) return true
  if (typeof entry.procStart === 'string' && /^\d+$/.test(entry.procStart)
      && typeof entry.pidDomain === 'string' && entry.pidDomain.startsWith('win32:')) {
    return Math.abs(Number((BigInt(entry.procStart) - FILETIME_EPOCH) / BigInt(10000)) - start) <= 1
  }
  if (typeof entry.startedAt === 'number') return start <= entry.startedAt + 1000
  return true
}

interface Part extends OwnershipState { failures: number }

export class WindowOwnership implements TypedDisposable {
  private readonly parts: Record<OwnedRuntime, Part> = {
    claude: { status: 'pending', failures: 0 },
    codex: { status: 'pending', failures: 0 },
  }
  private claude = new Set<string>()
  private codex = new Set<string>()
  private daemon = new Set<string>()
  private changed = false
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private again = false
  private disposed = false
  /** Start time each reported root had when first seen, or 'gone' once that
   *  process exited or its pid was reused: a stale terminal pid must never
   *  become another process's root. */
  private readonly rootPins = new Map<number, number | null | 'gone'>()
  /** Command lines never change for a live process. null: unreadable, until
   *  `until`. */
  private readonly commandLineCache = new Map<number, { start: number | undefined; line: string | null; until: number }>()
  /** Last lock probe per candidate thread, kept until `until`. */
  private readonly probed = new Map<string, { pids: number[]; until: number; identity: string }>()
  private readonly _onDidChange = new TypedEventEmitter<void>()

  /** Fires when a status or any owned/daemon set changes. */
  readonly onDidChange = this._onDidChange.event

  constructor(private readonly options: WindowOwnershipOptions) {}

  state(runtime: OwnedRuntime): OwnershipState {
    const { status, reason } = this.parts[runtime]
    return reason ? { status, reason } : { status }
  }

  start(): void {
    if (this.disposed || this.timer) return
    if (!this.options.platform) {
      const reason = `Not supported on ${process.platform}`
      for (const runtime of ['claude', 'codex'] as const) this.setPart(runtime, 'unavailable', reason)
      this.fireIfChanged()
      return
    }
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), this.options.intervalMs ?? 3000)
    this.timer.unref?.()
  }

  /** Re-read ownership now. Calls made while a refresh runs are folded into
   *  one more pass after it, so they see roots added in the meantime. */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.running) { this.again = true; return this.running }
    this.running = (async () => {
      try {
        do {
          this.again = false
          await this.update()
        } while (this.again && !this.disposed)
      } finally { this.running = null }
    })()
    return this.running
  }

  isClaudeSessionOwned(sessionId: string): boolean {
    return this.parts.claude.status === 'ok' && this.claude.has(sessionId)
  }

  isCodexThreadOwned(threadId: string): boolean {
    return this.parts.codex.status === 'ok' && this.codex.has(threadId)
  }

  /** Candidate Codex threads written by the shared CLI daemon, which can't be
   *  tied to any window. */
  daemonThreadIds(): ReadonlySet<string> {
    return this.parts.codex.status === 'ok' ? this.daemon : new Set()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.options.platform?.dispose()
    this._onDidChange.dispose()
  }

  private async update(): Promise<void> {
    const platform = this.options.platform
    if (!platform) return
    let tree: ProcessSnapshot
    try {
      // Roots first: a terminal pid read after the snapshot could look dead.
      const reported = [...await this.options.roots()]
      const procs = await platform.snapshot()
      const now = Date.now()
      for (const [pid, cached] of this.commandLineCache) {
        if (!procs.has(pid) || procs.get(pid)?.start !== cached.start || now >= cached.until) this.commandLineCache.delete(pid)
      }
      tree = new ProcessSnapshot(procs, this.pinRoots(reported, procs))
    } catch (err) {
      if (this.disposed) return
      this.fail('claude', err)
      this.fail('codex', err)
      this.fireIfChanged()
      return
    }

    // Claude first and on its own: its answer never waits on, or falls with,
    // the Codex lock probe.
    const claude = await this.readClaudeSessions(tree)
    if (this.disposed) return
    this.succeed('claude')
    if (!sameSet(claude, this.claude)) { this.claude = claude; this.changed = true }
    this.fireIfChanged()

    try {
      const { codex, daemon } = await this.readCodexLocks(platform, tree)
      if (this.disposed) return
      this.succeed('codex')
      if (!sameSet(codex, this.codex) || !sameSet(daemon, this.daemon)) {
        this.codex = codex
        this.daemon = daemon
        this.changed = true
      }
    } catch (err) {
      if (this.disposed) return
      this.fail('codex', err)
    }
    this.fireIfChanged()
  }

  private pinRoots(reported: number[], procs: Map<number, ProcessInfo>): Set<number> {
    const roots = new Set<number>()
    const seen = new Set<number>()
    for (const pid of reported) {
      if (!(pid > 0) || seen.has(pid)) continue
      seen.add(pid)
      const info = procs.get(pid)
      const pin = this.rootPins.get(pid)
      if (!info) { this.rootPins.set(pid, 'gone'); continue }
      if (pin === 'gone') continue
      const start = info.start ?? null
      if (pin === undefined) this.rootPins.set(pid, start)
      else if (pin !== null && start !== null && pin !== start) { this.rootPins.set(pid, 'gone'); continue }
      roots.add(pid)
    }
    for (const pid of [...this.rootPins.keys()]) if (!seen.has(pid)) this.rootPins.delete(pid)
    return roots
  }

  private async readClaudeSessions(tree: ProcessSnapshot): Promise<Set<string>> {
    const owned = new Set<string>()
    let names: string[]
    try { names = await fs.promises.readdir(this.options.claudeSessionsDir) } catch { return owned }
    for (const name of names) {
      const m = /^(\d+)\.json$/.exec(name)
      if (!m) continue
      const pid = Number(m[1])
      // Files of exited sessions linger; the name says whose it is, so only
      // live owned pids are read.
      if (!tree.isAlive(pid) || !tree.isOwned(pid)) continue
      try {
        const entry = JSON.parse(await fs.promises.readFile(path.join(this.options.claudeSessionsDir, name), 'utf8')) as {
          pid?: unknown; sessionId?: unknown; procStart?: unknown; pidDomain?: unknown; startedAt?: unknown
        }
        if (typeof entry.sessionId !== 'string' || (entry.pid !== undefined && entry.pid !== pid)) continue
        if (sameProcess(entry, tree.startOf(pid))) owned.add(entry.sessionId)
      } catch { /* being rewritten; next refresh */ }
    }
    return owned
  }

  private async readCodexLocks(platform: OwnershipPlatform, tree: ProcessSnapshot): Promise<{ codex: Set<string>; daemon: Set<string> }> {
    const codex = new Set<string>()
    const daemon = new Set<string>()
    // Thread ids name files: nothing hidden, nothing that leaves the folder.
    const ids = [...new Set(this.options.codexCandidates?.() ?? [])].filter(id => /^[^.\\/][^\\/]*$/.test(id))
    if (ids.length === 0) return { codex, daemon }
    // A thread nobody is writing has no lock file to probe.
    const locks = (await Promise.all(ids.map(async threadId => {
      const file = path.join(this.options.codexLocksDir, `${threadId}.lock`)
      try {
        const stat = await fs.promises.stat(file)
        return { threadId, file, identity: `${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}` }
      } catch { return null }
    }))).filter((l): l is { threadId: string; file: string; identity: string } => l !== null)
    for (const threadId of [...this.probed.keys()]) if (!ids.includes(threadId)) this.probed.delete(threadId)
    if (locks.length === 0) return { codex, daemon }

    // A held lock costs a few hundred ms to probe, and a thread held by
    // another process (the daemon, say) stays a candidate while it is active.
    // Its holders are probed again once one exits, the lock file is replaced,
    // or after a while.
    const now = Date.now()
    const due = locks.filter(({ threadId, identity }) => {
      const last = this.probed.get(threadId)
      return !last || last.pids.length === 0 || last.identity !== identity || now >= last.until
        || last.pids.some(pid => !tree.isAlive(pid))
    })
    if (due.length > 0) {
      const fresh = await platform.lockHolders(due.map(l => l.file))
      const [min, max] = REPROBE_FOREIGN_MS
      for (const { threadId, file, identity } of due) {
        this.probed.set(threadId, { pids: fresh.get(file) ?? [], until: now + min + Math.random() * (max - min), identity })
      }
    }
    const holders = new Map(locks.map(({ threadId, file }) => [file, this.probed.get(threadId)?.pids ?? []]))
    const unknown = [...new Set([...holders.values()].flat())].filter(pid => !this.commandLineCache.has(pid))
    if (unknown.length > 0) {
      const lines = await platform.commandLines(unknown)
      for (const pid of unknown) {
        const line = lines.get(pid)
        this.commandLineCache.set(pid, line
          ? { start: tree.startOf(pid), line, until: Infinity }
          : { start: tree.startOf(pid), line: null, until: Date.now() + UNKNOWN_COMMAND_LINE_MS })
      }
    }

    // The daemon writes CLI threads of every window and terminal, and may
    // still descend from this window while the `codex` that launched it runs
    // in one of its terminals: it is never owned. Strict: a holder whose
    // command line can't be read is never owned either.
    for (const { threadId, file } of locks) {
      const pids = holders.get(file) ?? []
      const lines = pids.map(pid => this.commandLineCache.get(pid)?.line ?? null)
      if (lines.some(line => line !== null && MANAGED_DAEMON.test(line))) daemon.add(threadId)
      else if (pids.some((pid, i) => lines[i] !== null && tree.isOwned(pid))) codex.add(threadId)
    }
    return { codex, daemon }
  }

  private succeed(runtime: OwnedRuntime): void {
    this.parts[runtime].failures = 0
    this.setPart(runtime, 'ok', undefined)
  }

  private fail(runtime: OwnedRuntime, err: unknown): void {
    const part = this.parts[runtime]
    part.failures++
    const message = err instanceof Error ? err.message : String(err)
    if (part.status === 'ok' && part.failures <= TOLERATED_FAILURES) {
      log.debug(`${runtime} ownership refresh failed (${part.failures}), keeping the last result:`, message)
      return
    }
    if (part.status !== 'unavailable') log.warn(`Cannot determine which ${runtime} sessions belong to this window:`, message)
    this.setPart(runtime, 'unavailable', message)
    if (runtime === 'claude' && this.claude.size > 0) { this.claude = new Set(); this.changed = true }
    if (runtime === 'codex' && (this.codex.size > 0 || this.daemon.size > 0)) {
      this.codex = new Set()
      this.daemon = new Set()
      this.changed = true
    }
  }

  private setPart(runtime: OwnedRuntime, status: OwnershipStatus, reason: string | undefined): void {
    const part = this.parts[runtime]
    if (part.status === status && part.reason === reason) return
    part.status = status
    part.reason = reason
    this.changed = true
  }

  private fireIfChanged(): void {
    if (!this.changed || this.disposed) return
    this.changed = false
    this._onDidChange.fire()
  }
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

// ─── Default platforms ─────────────────────────────────────────────────────

/** The platform for this OS, or null where ownership can't be determined. */
export function createDefaultOwnershipPlatform(): OwnershipPlatform | null {
  if (process.platform === 'win32') return new WindowsOwnershipPlatform()
  if (process.platform === 'darwin' || process.platform === 'linux') return new PosixOwnershipPlatform()
  return null
}

function run(file: string, args: string[], okExitCodes: number[] = [0]): Promise<string> {
  return new Promise((resolve, reject) => {
    // C locale: ps prints lstart in the English format Date.parse reads.
    const env = { ...process.env, LC_ALL: 'C' }
    execFile(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 10_000, env }, (err, stdout) => {
      const code = (err as { code?: unknown } | null)?.code
      if (!err || (typeof code === 'number' && okExitCodes.includes(code))) resolve(stdout)
      else reject(err)
    })
  })
}

/** macOS and Linux: ps for the tree and command lines; lsof for lock holders,
 *  or /proc/<pid>/fd on Linux without lsof. */
class PosixOwnershipPlatform implements OwnershipPlatform {
  private lsofMissing = false

  async snapshot(): Promise<Map<number, ProcessInfo>> {
    const procs = new Map<number, ProcessInfo>()
    for (const line of (await run('ps', ['-A', '-o', 'pid=,ppid=,lstart='])).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*(.*?)\s*$/.exec(line)
      if (!m) continue
      const start = Date.parse(m[3])
      procs.set(Number(m[1]), Number.isFinite(start) ? { ppid: Number(m[2]), start } : { ppid: Number(m[2]) })
    }
    if (procs.size === 0) throw new Error('ps listed no processes')
    return procs
  }

  async lockHolders(paths: string[]): Promise<Map<string, number[]>> {
    // Tools report resolved paths (/private/var on macOS); map them back.
    const byReal = new Map<string, string>()
    for (const p of paths) byReal.set(await fs.promises.realpath(p).catch(() => p), p)
    const result = new Map<string, number[]>()
    const add = (real: string, pid: number) => {
      const original = byReal.get(real)
      if (original === undefined) return
      const list = result.get(original) ?? []
      if (!list.includes(pid)) list.push(pid)
      result.set(original, list)
    }
    if (!this.lsofMissing) {
      try {
        // lsof exits 1 when none of the files is open.
        let pid = 0
        for (const line of (await run('lsof', ['-w', '-F', 'pn', '--', ...byReal.keys()], [0, 1])).split('\n')) {
          if (line.startsWith('p')) pid = Number(line.slice(1))
          else if (line.startsWith('n') && pid > 0) add(line.slice(1), pid)
        }
        return result
      } catch (err) {
        if (process.platform !== 'linux' || (err as { code?: unknown }).code !== 'ENOENT') throw err
        this.lsofMissing = true
      }
    }
    // Batched: one await per process, not per descriptor.
    const pids = (await fs.promises.readdir('/proc')).filter(e => /^\d+$/.test(e))
    for (let i = 0; i < pids.length; i += 64) {
      await Promise.all(pids.slice(i, i + 64).map(async pid => {
        let fds: string[]
        try { fds = await fs.promises.readdir(`/proc/${pid}/fd`) } catch { return } // other users' processes
        const links = await Promise.all(fds.map(fd => fs.promises.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')))
        for (const link of links) if (link) add(link, Number(pid))
      }))
    }
    return result
  }

  async commandLines(pids: number[]): Promise<Map<number, string>> {
    const lines = new Map<number, string>()
    // ps exits 1 when some of the pids have exited.
    for (const line of (await run('ps', ['-o', 'pid=,args=', '-p', pids.join(',')], [0, 1])).split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (m) lines.set(Number(m[1]), m[2])
    }
    return lines
  }

  dispose(): void { /* nothing long-lived */ }
}

/** Windows: long-lived Windows PowerShell helpers run this script. Each
 *  compiles the native calls once (Toolhelp snapshot, process times, Restart
 *  Manager) and answers one JSON line per request line. A parent pid that names a process started
 *  after its child is a reused id, so that edge is dropped there. The script
 *  goes in -EncodedCommand because stdin carries the requests. */
const WINDOWS_HELPER_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AgentFlowOwnership {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32W {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr h, ref PROCESSENTRY32W e);
  [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr h, ref PROCESSENTRY32W e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, IntPtr apps, uint nSvc, string[] svcs);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint n, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);

  static long CreationTime(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return 0;
    try { long c, e, k, u; return GetProcessTimes(h, out c, out e, out k, out u) ? c : 0; }
    finally { CloseHandle(h); }
  }

  // [[pid, ppid, creation ms since 1970 or 0], ...]
  public static string Snapshot() {
    IntPtr snap = CreateToolhelp32Snapshot(0x2, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) throw new Exception("CreateToolhelp32Snapshot failed");
    var pids = new List<uint>(); var ppids = new List<uint>();
    try {
      var e = new PROCESSENTRY32W(); e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (Process32First(snap, ref e)) {
        do { pids.Add(e.th32ProcessID); ppids.Add(e.th32ParentProcessID); } while (Process32Next(snap, ref e));
      }
    } finally { CloseHandle(snap); }
    var created = new Dictionary<uint, long>();
    foreach (var p in pids) created[p] = CreationTime(p);
    var sb = new StringBuilder("[");
    for (int i = 0; i < pids.Count; i++) {
      uint ppid = ppids[i]; long pc; long cc = created[pids[i]];
      if (ppid != 0 && cc != 0 && created.TryGetValue(ppid, out pc) && pc != 0 && pc > cc) ppid = 0;
      long ms = cc != 0 ? (cc - 116444736000000000L) / 10000 : 0;
      if (i > 0) sb.Append(',');
      sb.Append('[').Append(pids[i]).Append(',').Append(ppid).Append(',').Append(ms).Append(']');
    }
    return sb.Append(']').ToString();
  }

  // One Restart Manager session per file: a session reports the union of the
  // holders of everything registered in it.
  public static string Holders(string path) {
    uint h;
    int r = RmStartSession(out h, 0, Guid.NewGuid().ToString());
    if (r != 0) throw new Exception("RmStartSession failed: " + r);
    try {
      r = RmRegisterResources(h, 1, new string[] { path }, 0, IntPtr.Zero, 0, null);
      if (r != 0) throw new Exception("RmRegisterResources failed: " + r);
      uint needed = 0, n = 0, reasons = 0;
      r = RmGetList(h, out needed, ref n, null, ref reasons);
      if (r == 0) return "[]";
      if (r != 234) throw new Exception("RmGetList failed: " + r);
      var info = new RM_PROCESS_INFO[needed]; n = needed;
      r = RmGetList(h, out needed, ref n, info, ref reasons);
      if (r != 0) throw new Exception("RmGetList failed: " + r);
      var sb = new StringBuilder("[");
      for (int i = 0; i < n; i++) { if (i > 0) sb.Append(','); sb.Append(info[i].Process.dwProcessId); }
      return sb.Append(']').ToString();
    } finally { RmEndSession(h); }
  }
}
'@
$utf8 = New-Object System.Text.UTF8Encoding $false
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true
while ($null -ne ($line = $stdin.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $id = 0
  try {
    $req = ConvertFrom-Json $line
    $id = [int]$req.id
    switch ($req.op) {
      'snapshot' { $stdout.WriteLine('{"id":' + $id + ',"procs":' + [AgentFlowOwnership]::Snapshot() + '}') }
      'holders' {
        $parts = @(foreach ($p in @($req.paths)) { [AgentFlowOwnership]::Holders([string]$p) })
        $stdout.WriteLine('{"id":' + $id + ',"holders":[' + ($parts -join ',') + ']}')
      }
      'cmdlines' {
        $ids = @($req.pids | ForEach-Object { [int]$_ })
        $parts = @()
        if ($ids.Count -gt 0) {
          $filter = ($ids | ForEach-Object { "ProcessId=$_" }) -join ' OR '
          $parts = @(foreach ($p in @(Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,CommandLine)) {
            '[' + $p.ProcessId + ',' + (ConvertTo-Json ([string]$p.CommandLine) -Compress) + ']'
          })
        }
        $stdout.WriteLine('{"id":' + $id + ',"cmdlines":[' + ($parts -join ',') + ']}')
      }
      default { throw 'unknown op' }
    }
  } catch {
    $stdout.WriteLine('{"id":' + $id + ',"error":' + (ConvertTo-Json ([string]$_.Exception.Message) -Compress) + '}')
  }
}
`

export interface WindowsHelperOptions {
  /** Program and arguments; the default is Windows PowerShell running the
   *  helper script. Tests substitute a stand-in. */
  command?: string
  args?: string[]
  /** For the first answer, which includes compiling the native calls. */
  startTimeoutMs?: number
  requestTimeoutMs?: number
  /** Added per path to a holders request: each lock costs a Restart Manager
   *  session, so a fixed timeout would kill a helper that is just busy. */
  perPathTimeoutMs?: number
  /** Wait before the first respawn; doubles with each respawn in a row. */
  restartDelayMs?: number
  maxRestartDelayMs?: number
}

/** Helpers that die before answering anything; past this, stop respawning. */
const MAX_HELPER_START_FAILURES = 3
/** A helper that lived this long resets the respawn delay. */
const HEALTHY_HELPER_MS = 60_000

interface PendingRequest {
  resolve: (reply: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/** Windows ownership over two helpers, so a slow or hung lock probe never
 *  touches the process snapshot that Claude ownership depends on. The lock
 *  helper starts only when there is a Codex candidate to probe; each has its
 *  own timeouts, respawn backoff and start-failure count. */
export class WindowsOwnershipPlatform implements OwnershipPlatform {
  private readonly processes: HelperChannel
  private locks: HelperChannel | null = null
  private disposed = false

  constructor(private readonly options: WindowsHelperOptions = {}) {
    this.processes = new HelperChannel('process', options)
  }

  async snapshot(): Promise<Map<number, ProcessInfo>> {
    const reply = await this.processes.request({ op: 'snapshot' })
    const procs = new Map<number, ProcessInfo>()
    for (const [pid, ppid, start] of reply.procs as Array<[number, number, number?]>) {
      procs.set(pid, start ? { ppid, start } : { ppid })
    }
    if (procs.size === 0) throw new Error('process snapshot is empty')
    return procs
  }

  async lockHolders(paths: string[]): Promise<Map<string, number[]>> {
    // Answers come in request order, so paths never have to survive the trip.
    const reply = await this.lockChannel().request({ op: 'holders', paths }, paths.length)
    const holders = reply.holders as number[][]
    const result = new Map<string, number[]>()
    paths.forEach((p, i) => result.set(p, holders[i] ?? []))
    return result
  }

  async commandLines(pids: number[]): Promise<Map<number, string>> {
    // Only asked about lock holders, so it shares their helper.
    const reply = await this.lockChannel().request({ op: 'cmdlines', pids })
    return new Map(reply.cmdlines as Array<[number, string]>)
  }

  dispose(): void {
    this.disposed = true
    this.processes.dispose()
    this.locks?.dispose()
  }

  private lockChannel(): HelperChannel {
    if (!this.locks) {
      this.locks = new HelperChannel('lock', this.options)
      if (this.disposed) this.locks.dispose()
    }
    return this.locks
  }
}

/** One helper process: requests out on stdin, one JSON line back for each. */
class HelperChannel {
  private child: ChildProcessWithoutNullStreams | null = null
  private answered = false
  private startFailures = 0
  private restarts = 0
  private spawnedAt = 0
  private nextSpawnAt = 0
  private lastFailure = ''
  private stderrTail = ''
  private nextId = 1
  private buffer = ''
  private readonly pending = new Map<number, PendingRequest>()
  private disposed = false

  /** 'process' or 'lock': names the helper in failure reasons. */
  constructor(private readonly role: string, private readonly options: WindowsHelperOptions) {}

  dispose(): void {
    this.disposed = true
    this.stop(new Error('disposed'))
  }

  request(fields: Record<string, unknown>, paths = 0): Promise<Record<string, unknown>> {
    if (this.disposed) return Promise.reject(new Error('disposed'))
    if (this.startFailures >= MAX_HELPER_START_FAILURES) {
      return Promise.reject(new Error(`The PowerShell ${this.role} helper failed to start ${this.startFailures} times: ${this.lastFailure}`))
    }
    if (!this.child) {
      const wait = this.nextSpawnAt - Date.now()
      if (wait > 0) return Promise.reject(new Error(`${this.lastFailure}; restarting the ${this.role} helper in ${Math.ceil(wait / 1000)}s`))
      try { this.spawnHelper() } catch (err) { return Promise.reject(err) }
    }
    const child = this.child!
    const id = this.nextId++
    const timeoutMs = (this.options.requestTimeoutMs ?? 10_000) + paths * (this.options.perPathTimeoutMs ?? 1_500)
    return new Promise((resolve, reject) => {
      // A helper that stops answering is restarted on a later request.
      const timer = setTimeout(() => this.stop(new Error(this.withStderr(`The PowerShell ${this.role} helper did not answer in time`))),
        this.answered ? timeoutMs : Math.max(timeoutMs, this.options.startTimeoutMs ?? 30_000))
      this.pending.set(id, { resolve, reject, timer })
      child.stdin.write(JSON.stringify({ id, ...fields }) + '\n')
    })
  }

  private spawnHelper(): void {
    const command = this.options.command
      ?? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const args = this.options.args ?? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', Buffer.from(WINDOWS_HELPER_SCRIPT, 'utf16le').toString('base64')]
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    this.answered = false
    this.buffer = ''
    this.stderrTail = ''
    this.spawnedAt = Date.now()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onData(chunk))
    child.stderr.setEncoding('utf8')
    // Kept for failure reasons: a policy block or a compile error says why here.
    child.stderr.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-2000) })
    child.stdin.on('error', () => { /* the exit handler reports it */ })
    const gone = (why: string) => {
      if (this.child !== child) return
      this.child = null
      this.died(new Error(this.withStderr(why)))
    }
    child.on('error', err => gone(`The PowerShell ${this.role} helper failed: ${err.message}`))
    child.on('exit', code => gone(`The PowerShell ${this.role} helper exited (${code})`))
  }

  private withStderr(message: string): string {
    // PowerShell wraps progress and errors in CLIXML; keep only the text.
    const text = this.stderrTail.replace(/#< CLIXML/g, '').replace(/<[^>]+>/g, ' ').replace(/_x000D__x000A_/g, ' ')
      .replace(/\s+/g, ' ').trim()
    return text ? `${message}: ${text.slice(-300)}` : message
  }

  /** Bookkeeping for a helper that exited or was stopped. */
  private died(err: Error): void {
    if (!this.answered) this.startFailures++
    // Respawning a helper that keeps dying costs a PowerShell start each
    // time, so wait longer each time, unless the last one ran a good while.
    if (this.answered && Date.now() - this.spawnedAt > HEALTHY_HELPER_MS) this.restarts = 0
    const base = this.options.restartDelayMs ?? 1_000
    this.nextSpawnAt = Date.now() + Math.min(this.options.maxRestartDelayMs ?? 60_000, base * 2 ** this.restarts)
    this.restarts++
    this.lastFailure = err.message
    this.rejectAll(err)
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, nl).trim()
      this.buffer = this.buffer.slice(nl + 1)
      if (!line) continue
      let reply: Record<string, unknown>
      try { reply = JSON.parse(line) as Record<string, unknown> } catch { continue }
      this.answered = true
      this.startFailures = 0
      const request = this.pending.get(reply.id as number)
      if (!request) continue
      this.pending.delete(reply.id as number)
      clearTimeout(request.timer)
      if (typeof reply.error === 'string') request.reject(new Error(reply.error))
      else request.resolve(reply)
    }
  }

  private stop(err: Error): void {
    const child = this.child
    this.child = null
    if (child) {
      try { child.kill() } catch { /* already gone */ }
      if (!this.disposed) { this.died(err); return }
    }
    this.rejectAll(err)
  }

  private rejectAll(err: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(err)
    }
    this.pending.clear()
  }
}
