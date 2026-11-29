/**
 * The panel is told while the window's sessions are still being worked out,
 * so it doesn't sit at LIVE with nothing in it. And the window's roots are
 * read from the terminals afresh each time: VS Code swaps a terminal's
 * processId when it relaunches the shell.
 *
 * Runs against a fake HOME and CODEX_HOME, set before src/ loads.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

import type * as ExtensionModule from '../src/extension'
import type * as OwnershipModule from '../src/window-ownership'

const EXTENSION_ROOT = path.resolve(__dirname, '..')

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME }
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-pending-')))
const home = path.join(sandbox, 'home')
const codexHome = path.join(sandbox, 'codex')
const workspace = path.join(sandbox, 'workspace')
for (const dir of [home, codexHome, workspace]) fs.mkdirSync(dir, { recursive: true })
process.env.HOME = home
process.env.USERPROFILE = home
process.env.CODEX_HOME = codexHome

type Message = { type: string; [key: string]: any }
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
vscode.workspace.getConfiguration = () => ({ get: (key: string, fallback?: unknown) => key === 'runtime' ? 'auto' : fallback })
Object.assign(vscode.window, {
  setStatusBarMessage: () => disposable,
  showWarningMessage: () => undefined,
  registerWebviewPanelSerializer: (_viewType: string, s: typeof serializer) => { serializer = s; return disposable },
})

const M = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string }
const originalResolve = M._resolveFilename
M._resolveFilename = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? shimPath : originalResolve.call(this, request, ...rest)
}

const posted: Message[] = []
let fromWebview: ((message: unknown) => void) | undefined
const fakeWebviewPanel = {
  webview: {
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (uri: unknown) => uri,
    postMessage: (message: Message) => { posted.push(message); return Promise.resolve(true) },
    onDidReceiveMessage: (listener: (message: unknown) => void) => { fromWebview = listener; return disposable },
  },
  onDidDispose: () => disposable,
  reveal: () => {},
}

describe('window scope while pending', () => {
  let extension: typeof ExtensionModule
  const context = {
    subscriptions: [] as { dispose(): void }[],
    extensionUri: { fsPath: EXTENSION_ROOT },
    globalState: { get: () => undefined, update: async () => {} },
  }

  before(async () => {
    assert.equal(os.homedir(), home, 'os.homedir() must be the fake home before src/ loads')
    const { WindowOwnership } = require(path.join(EXTENSION_ROOT, 'src', 'window-ownership')) as typeof OwnershipModule
    // A platform whose first answer never comes: ownership stays pending.
    const stalled: OwnershipModule.OwnershipPlatform = {
      snapshot: () => new Promise(() => {}),
      lockHolders: () => new Promise(() => {}),
      commandLines: () => new Promise(() => {}),
      dispose: () => {},
    }
    extension = require(path.join(EXTENSION_ROOT, 'src', 'extension')) as typeof ExtensionModule
    extension.setWindowOwnershipFactoryForTests(() => new WindowOwnership({
      platform: stalled, roots: () => [process.pid],
      claudeSessionsDir: path.join(home, '.claude', 'sessions'), codexLocksDir: path.join(codexHome, 'thread-writer-locks'),
    }))
    await extension.activate(context as never)
    await serializer!.deserializeWebviewPanel(fakeWebviewPanel)
    fromWebview!({ type: 'ready' })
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

  it('posts the pending scope on ready', () => {
    const scope = posted.find(m => m.type === 'config' && m.config.scope)?.config.scope
    assert.deepEqual(scope, { claude: { status: 'pending' }, codex: { status: 'pending' }, hiddenDaemonCodex: 0 })
  })

  it('reads terminal roots afresh, leaving out pids that don\'t resolve', async () => {
    let shell = 4242
    const relaunching = { get processId() { return Promise.resolve(shell) } }
    const never = { processId: new Promise<number | undefined>(() => {}) }
    const none = { processId: Promise.resolve(undefined) }
    const failing = { processId: Promise.reject(new Error('disposed')) }
    failing.processId.catch(() => {})
    assert.deepEqual(await extension.readWindowRoots([relaunching, never, none, failing], 50), [process.pid, 4242])
    shell = 4343 // the shell was relaunched
    assert.deepEqual(await extension.readWindowRoots([relaunching], 50), [process.pid, 4343])
  })
})
