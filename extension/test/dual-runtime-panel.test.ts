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
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

import type * as ExtensionModule from '../src/extension'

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
const claudeFile = path.join(claudeProjectDir, `${CLAUDE_ID}.jsonl`)
const codexFile = path.join(codexDayDir, `rollout-2026-01-01T00-00-00-${CODEX_ID}.jsonl`)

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
  const context = {
    subscriptions: [] as { dispose(): void }[],
    extensionUri: { fsPath: EXTENSION_ROOT },
    globalState: { get: () => undefined, update: async () => {} },
  }

  before(async () => {
    // Everything below writes under os.homedir(); refuse to run against the real one.
    assert.equal(os.homedir(), home, 'os.homedir() must be the fake home before src/ loads')

    fs.mkdirSync(claudeProjectDir, { recursive: true })
    fs.mkdirSync(codexDayDir, { recursive: true })
    // A Codex session mid-turn in the same workspace, already running when VS Code starts.
    fs.writeFileSync(codexFile, codexRecord('session_meta', { cwd: workspace, source: 'cli' })
      + codexEvent('task_started', { turn_id: 'one' }) + codexUser('Refactor the parser'))

    extension = require(path.join(EXTENSION_ROOT, 'src', 'extension')) as typeof ExtensionModule
    await extension.activate(context as never)
    assert.ok(serializer, 'activate() registers the panel serializer')
    await serializer.deserializeWebviewPanel(fakeWebviewPanel)
    assert.ok(fromWebview, 'the panel listens to the webview')
    fromWebview({ type: 'ready' })
  })

  after(() => {
    extension?.deactivate()
    for (const d of context.subscriptions) { try { d.dispose() } catch { /* already disposed */ } }
    M._resolveFilename = originalResolve
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(sandbox, { recursive: true, force: true })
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
    const list = posted.find(m => m.type === 'session-list')
    assert.deepEqual(list?.sessions.map((s: { id: string }) => s.id), [CODEX_ID])
  })

  it('announces a Claude session created after start and forwards its events', async () => {
    fs.writeFileSync(claudeFile, line(claudeUser('Fix the watcher')))
    await waitFor('session-started for the Claude session', () => sessionStarts(CLAUDE_ID).length > 0)
    await waitFor('the Claude orchestrator spawn', () => mainSpawns(CLAUDE_ID).length > 0)

    fs.appendFileSync(claudeFile, line(claudeToolUse('toolu_1')))
    await waitFor('a live Claude tool call', () => eventsFor(CLAUDE_ID).some(e => e.type === 'tool_call_start'))
    assert.equal(sessionStarts(CLAUDE_ID).length, 1)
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
})
