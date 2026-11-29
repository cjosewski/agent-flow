/**
 * Both runtimes wired to one panel, end to end through activate().
 *
 * With agentVisualizer.runtime = 'auto' the Claude and Codex watchers share a
 * single VisualizerPanel. The webview auto-selects whichever session the
 * extension announces with 'session-started' (web/hooks/use-vscode-bridge.ts),
 * so a runtime that re-announces a session it already reported takes the
 * selection away from the session the user is watching, and a 'session-ended'
 * closes the tab. Codex finishes and starts its orchestrator on every turn
 * (task_complete / task_started); neither may announce or end the tab, or the
 * panel jumps off an active Claude session every time Codex takes a turn.
 *
 * Runs against a fake HOME (~/.claude) and CODEX_HOME. Both are read when the
 * modules load, so env is set before anything from src/ is required.
 *
 * The panel shows only sessions started from its own VS Code window. Window
 * ownership is injected over a fake process tree: the fixture sessions are run
 * by a child of this process (the stand-in extension host); another Claude
 * session in the same workspace is run by an unrelated process, and another
 * Codex thread by the shared Codex CLI daemon.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'
import * as http from 'node:http'

import type * as ExtensionModule from '../src/extension'
import type * as OwnershipModule from '../src/window-ownership'

// Resolved from this file so the test runs from any cwd.
const EXTENSION_ROOT = path.resolve(__dirname, '..')

// ─── Fake home, set before any src/ module loads ───────────────────────────

const saved = {
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME,
}
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-dual-')))
const home = path.join(sandbox, 'home')
const codexHome = path.join(sandbox, 'codex')
const workspace = path.join(sandbox, 'workspace')
for (const dir of [home, codexHome, workspace]) fs.mkdirSync(dir, { recursive: true })
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CODEX_HOME = codexHome

// ─── vscode stub: the shim plus what activate() and the panel touch ────────

type Message = { type: string; [key: string]: any }
type Listener = (message: unknown) => void
const disposable = { dispose() {} }
let serializer: { deserializeWebviewPanel(panel: unknown): Promise<void> } | undefined

const shimPath = path.join(EXTENSION_ROOT, '..', 'scripts', 'vscode-shim.js')
const vscode = require(shimPath)
Object.assign(vscode, {
  ViewColumn: { One: 1, Beside: -2 },
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
    joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: path.join(base.fsPath, ...parts) }),
  },
  commands: { registerCommand: () => disposable, executeCommand: async () => undefined },
})
vscode.workspace.workspaceFolders = [{ uri: { fsPath: workspace } }]
vscode.workspace.getConfiguration = () => ({
  get: (key: string, fallback?: unknown) => key === 'runtime' ? 'auto' : fallback,
})
Object.assign(vscode.window, {
  setStatusBarMessage: () => disposable,
  showWarningMessage: () => undefined,
  showErrorMessage: () => undefined,
  createWebviewPanel: () => { throw new Error('the test opens the panel through the serializer') },
  registerWebviewPanelSerializer: (_viewType: string, s: typeof serializer) => { serializer = s; return disposable },
})

const M = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string }
const originalResolve = M._resolveFilename
M._resolveFilename = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? shimPath : originalResolve.call(this, request, ...rest)
}

// ─── Fixtures ──────────────────────────────────────────────────────────────

const line = (entry: unknown) => JSON.stringify(entry) + '\n'
const claudeUser = (text: string) => ({ type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } })
const claudeToolUse = (id: string) => ({
  type: 'assistant', uuid: `a-${id}`,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.ts' } }] },
})
const codexRecord = (type: string, payload: object) => line({ timestamp: new Date().toISOString(), type, payload })
const codexEvent = (type: string, fields = {}) => codexRecord('event_msg', { type, ...fields })
const codexUser = (text: string) => codexRecord('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })

const claudeProjectDir = path.join(home, '.claude', 'projects', workspace.replace(/[^a-zA-Z0-9]/g, '-'))
const codexDayDir = path.join(codexHome, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'))
const CLAUDE_ID = '00000000-0000-0000-0000-00000000c1a0'
const CODEX_ID = '00000000-0000-0000-0000-00000000c0de'
/** Same workspace, but run by a process outside this window. */
const FOREIGN_CLAUDE_ID = '00000000-0000-0000-0000-00000000f0e1'
/** Same workspace, written by the shared Codex CLI daemon. */
const DAEMON_CODEX_ID = '00000000-0000-0000-0000-0000000da0e0'
const claudeFile = path.join(claudeProjectDir, `${CLAUDE_ID}.jsonl`)
const foreignClaudeFile = path.join(claudeProjectDir, `${FOREIGN_CLAUDE_ID}.jsonl`)
const codexFile = path.join(codexDayDir, `rollout-2026-01-01T00-00-00-${CODEX_ID}.jsonl`)
const daemonCodexFile = path.join(codexDayDir, `rollout-2026-01-01T00-00-00-${DAEMON_CODEX_ID}.jsonl`)

// ─── Window ownership over a fake process tree ─────────────────────────────

const OWNED_PID = 910001 // child of this process: runs CLAUDE_ID and CODEX_ID
const FOREIGN_PID = 910002 // e.g. claude in an external terminal
const DAEMON_PID = 910003 // codex app-server --managed-daemon, no parent
const claudeSessionsDir = path.join(home, '.claude', 'sessions')
const codexLocksDir = path.join(codexHome, 'thread-writer-locks')
const fakePlatform: OwnershipModule.OwnershipPlatform = {
  snapshot: async () => new Map([
    [process.pid, { ppid: process.ppid }], [OWNED_PID, { ppid: process.pid }], [FOREIGN_PID, { ppid: 1 }], [DAEMON_PID, { ppid: 0 }],
  ]),
  lockHolders: async (paths: string[]) => new Map(paths.map(p => [p,
    path.basename(p) === `${CODEX_ID}.lock` ? [OWNED_PID] : path.basename(p) === `${DAEMON_CODEX_ID}.lock` ? [DAEMON_PID] : []])),
  commandLines: async (pids: number[]) => new Map(pids.filter(p => p === DAEMON_PID || p === OWNED_PID)
    .map(p => [p, p === DAEMON_PID ? 'codex.exe app-server --listen unix:// --managed-daemon' : 'codex.exe --no-daemon'])),
  dispose: () => {},
}

// ─── Fake webview panel ────────────────────────────────────────────────────

const posted: Message[] = []
let fromWebview: Listener | undefined
const fakeWebviewPanel = {
  webview: {
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (uri: unknown) => uri,
    postMessage: (message: Message) => { posted.push(message); return Promise.resolve(true) },
    onDidReceiveMessage: (listener: Listener) => { fromWebview = listener; return disposable },
  },
  onDidDispose: () => disposable,
  reveal: () => {},
}

const scopes = () => posted.filter(m => m.type === 'config' && m.config.scope).map(m => m.config.scope)
const hookPort = () => {
  const status = posted.find(m => m.type === 'connection-status' && /^Hooks :\d+/.test(m.source))
  return status ? Number(/^Hooks :(\d+)/.exec(status.source)![1]) : undefined
}
function postHook(port: number, payload: object): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers: { 'Content-Type': 'application/json' } }, res => {
      res.resume()
      res.on('end', () => resolve())
    })
    req.on('error', reject)
    req.end(JSON.stringify(payload))
  })
}
const sessionStarts = (id: string) => posted.filter(m => m.type === 'session-started' && m.session.id === id)
const eventsFor = (id: string) => posted.filter(m => m.type === 'agent-event' && m.event.sessionId === id).map(m => m.event)
const mainSpawns = (id: string) => eventsFor(id).filter(e => e.type === 'agent_spawn' && e.payload?.isMain)

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      const seen = posted.map(m => m.type === 'agent-event' ? `agent-event:${m.event.type}:${m.event.sessionId?.slice(-4)}`
        : m.type === 'session-started' ? `session-started:${m.session.id.slice(-4)}` : m.type)
      assert.fail(`timed out waiting for ${what}; panel received: ${seen.join(', ')}`)
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

describe('Claude and Codex runtimes on one panel (runtime: auto)', () => {
  let extension: typeof ExtensionModule
  const prepended: { variable: string; value: string }[] = []
  const context = {
    subscriptions: [] as { dispose(): void }[],
    extensionUri: { fsPath: EXTENSION_ROOT },
    globalState: { get: () => undefined, update: async () => {} },
    globalStorageUri: { fsPath: path.join(sandbox, 'global-storage') },
    environmentVariableCollection: {
      description: '',
      prepend: (variable: string, value: string) => { prepended.push({ variable, value }) },
      clear: () => { prepended.length = 0 },
    },
  }

  before(async () => {
    // Everything below writes under os.homedir(); refuse to run against the real one.
    assert.equal(os.homedir(), home, 'os.homedir() must be the fake home before src/ loads')

    fs.mkdirSync(claudeProjectDir, { recursive: true })
    fs.mkdirSync(codexDayDir, { recursive: true })
    // A Codex session mid-turn in the same workspace, already running when VS Code starts.
    fs.writeFileSync(codexFile, codexRecord('session_meta', { cwd: workspace, source: 'cli' })
      + codexEvent('task_started', { turn_id: 'one' }) + codexUser('Refactor the parser'))
    // A Codex CLI session in the same workspace, run by the shared daemon.
    // Records without timestamps, so its file time alone says when it goes idle.
    fs.writeFileSync(daemonCodexFile, line({ type: 'session_meta', payload: { cwd: workspace, source: 'cli' } })
      + line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'one' } }))

    fs.mkdirSync(claudeSessionsDir, { recursive: true })
    fs.writeFileSync(path.join(claudeSessionsDir, `${OWNED_PID}.json`), JSON.stringify({ pid: OWNED_PID, sessionId: CLAUDE_ID, cwd: workspace }))
    fs.writeFileSync(path.join(claudeSessionsDir, `${FOREIGN_PID}.json`), JSON.stringify({ pid: FOREIGN_PID, sessionId: FOREIGN_CLAUDE_ID, cwd: workspace }))
    fs.mkdirSync(codexLocksDir, { recursive: true })
    for (const id of [CODEX_ID, DAEMON_CODEX_ID]) fs.writeFileSync(path.join(codexLocksDir, `${id}.lock`), '')

    const { WindowOwnership } = require(path.join(EXTENSION_ROOT, 'src', 'window-ownership')) as typeof OwnershipModule
    // The Codex runtime's candidates once it runs. CODEX_ID is seeded so that
    // it is known before activate(), as if already probed; the daemon's thread
    // goes the real way: rejected by the watcher, then probed.
    let runtimeCandidates: () => string[] = () => []
    const ownership = new WindowOwnership({
      platform: fakePlatform, roots: () => [process.pid], claudeSessionsDir, codexLocksDir, intervalMs: 200,
      codexCandidates: () => [CODEX_ID, ...runtimeCandidates()],
    })
    await ownership.refresh()
    assert.equal(ownership.isCodexThreadOwned(CODEX_ID), true)

    extension = require(path.join(EXTENSION_ROOT, 'src', 'extension')) as typeof ExtensionModule
    extension.setWindowOwnershipFactoryForTests((_context, codexCandidates) => {
      runtimeCandidates = codexCandidates
      return ownership
    })
    await extension.activate(context as never)
    assert.ok(serializer, 'activate() registers the panel serializer')
    await serializer.deserializeWebviewPanel(fakeWebviewPanel)
    assert.ok(fromWebview, 'the panel listens to the webview')
    fromWebview({ type: 'ready' })
  })

  after(() => {
    extension?.deactivate()
    extension?.setWindowOwnershipFactoryForTests(undefined)
    for (const d of context.subscriptions) { try { d.dispose() } catch { /* already disposed */ } }
    M._resolveFilename = originalResolve
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(sandbox, { recursive: true, force: true })
  })

  it('puts the codex --no-daemon wrapper first on PATH for terminals', () => {
    assert.equal(prepended.length, 1)
    assert.equal(prepended[0].variable, 'PATH')
    const dir = prepended[0].value.slice(0, -path.delimiter.length)
    assert.ok(prepended[0].value.endsWith(path.delimiter))
    assert.ok(fs.existsSync(path.join(dir, 'codex')), 'the sh wrapper is installed')
    assert.match(fs.readFileSync(path.join(dir, 'codex'), 'utf8'), /--no-daemon/)
  })

  it('starts both runtimes and reports both on ready', () => {
    const status = posted.find(m => m.type === 'connection-status' && /\+/.test(m.source))
    assert.ok(status, `combined connection status posted; got ${JSON.stringify(posted.filter(m => m.type === 'connection-status'))}`)
    // Claude's half is 'Hooks :<port> + session watcher' (or 'Session watcher' when
    // another window owns the hook port); Codex's half follows it.
    assert.match(status.source, /^(Hooks :\d+ \+ session watcher|Session watcher) \+ Codex session watcher \(/)
    // The panel is told which runtimes run, so a single-runtime setting shows.
    const runtimes = posted.find(m => m.type === 'config' && m.config.runtimes)
    assert.deepEqual(runtimes?.config.runtimes, ['claude', 'codex'])
    // The daemon's Codex session is in the workspace but not this window's.
    const list = posted.find(m => m.type === 'session-list')
    assert.deepEqual(list?.sessions.map((s: { id: string }) => s.id), [CODEX_ID])
  })

  it('tells the panel it is limited to this window and why a Codex session is hidden', async () => {
    const ok = { claude: { status: 'ok' }, codex: { status: 'ok' } }
    assert.deepEqual(scopes()[0], { ...ok, hiddenDaemonCodex: 0 }, 'posted on ready')
    await waitFor('the daemon thread to be counted', () => scopes().at(-1)?.hiddenDaemonCodex === 1)
    assert.deepEqual(scopes().at(-1), { ...ok, hiddenDaemonCodex: 1 })
    assert.deepEqual(sessionStarts(DAEMON_CODEX_ID), [])
    assert.deepEqual(eventsFor(DAEMON_CODEX_ID), [])
  })

  it('announces a Claude session created after start and forwards its events', async () => {
    fs.writeFileSync(claudeFile, line(claudeUser('Fix the watcher')))
    await waitFor('session-started for the Claude session', () => sessionStarts(CLAUDE_ID).length > 0)
    await waitFor('the Claude orchestrator spawn', () => mainSpawns(CLAUDE_ID).length > 0)

    fs.appendFileSync(claudeFile, line(claudeToolUse('toolu_1')))
    await waitFor('a live Claude tool call', () => eventsFor(CLAUDE_ID).some(e => e.type === 'tool_call_start'))
    assert.equal(sessionStarts(CLAUDE_ID).length, 1)
  })

  it('never shows a Claude session of this workspace that another process runs', async () => {
    fs.writeFileSync(foreignClaudeFile, line(claudeUser('Not from this window')))
    fs.appendFileSync(foreignClaudeFile, line(claudeToolUse('toolu_foreign')))
    const port = hookPort()
    assert.ok(port, 'the hook server runs on its own port')
    // Its hook events don't get through either; the owned session's do.
    await postHook(port, { session_id: FOREIGN_CLAUDE_ID, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'b.ts' }, tool_use_id: 'hook-foreign' })
    await postHook(port, { session_id: CLAUDE_ID, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'c.ts' }, tool_use_id: 'hook-owned' })
    await waitFor('the owned session\'s hook event', () => eventsFor(CLAUDE_ID).some(e => e.payload?.toolUseId === 'hook-owned'))
    // Several watcher scans (1s apart) and ownership refreshes (200ms).
    await new Promise(resolve => setTimeout(resolve, 2500))
    assert.deepEqual(sessionStarts(FOREIGN_CLAUDE_ID), [])
    assert.deepEqual(eventsFor(FOREIGN_CLAUDE_ID), [])
    assert.equal(posted.some(m => m.type === 'session-list' && m.sessions.some((s: { id: string }) => s.id === FOREIGN_CLAUDE_ID)), false)
  })

  // Runs after the Claude test above: it needs the Claude session to be the
  // one the panel last selected.
  it('does not re-announce a known Codex session when it takes another turn', async () => {
    assert.equal(sessionStarts(CLAUDE_ID).length, 1, 'the Claude session is the last one announced')
    const spawnsBefore = mainSpawns(CODEX_ID).length

    fs.appendFileSync(codexFile, codexEvent('task_complete', { turn_id: 'one' })
      + codexEvent('task_started', { turn_id: 'two' }) + codexUser('Now add tests'))
    // resume() reports the lifecycle before it re-spawns the orchestrator, so
    // once the new spawn is here every lifecycle message for the turn is too.
    await waitFor('the Codex orchestrator to resume', () => mainSpawns(CODEX_ID).length > spawnsBefore)

    // Codex was announced in the session list on ready. Any session-started for
    // it now makes the webview switch away from the Claude session.
    assert.deepEqual(sessionStarts(CODEX_ID), [], 'a Codex turn must not post session-started for a known session')
    assert.deepEqual(posted.filter(m => m.type === 'session-ended' && m.sessionId === CODEX_ID), [],
      'a finished Codex turn must not end its tab')
    const last = [...posted].reverse().find(m => m.type === 'session-started')
    assert.equal(last?.session.id, CLAUDE_ID, 'the last announced session is still the Claude one')
  })

  it('re-posts the hidden count when the daemon\'s session goes idle', async () => {
    assert.equal(scopes().at(-1)?.hiddenDaemonCodex, 1)
    const old = new Date(Date.now() - 24 * 3600_000)
    fs.utimesSync(daemonCodexFile, old, old)
    await waitFor('the hidden count to drop', () => scopes().at(-1)?.hiddenDaemonCodex === 0)
    assert.deepEqual(sessionStarts(DAEMON_CODEX_ID), [])
  })
})
