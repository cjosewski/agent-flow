import * as vscode from 'vscode'
import * as os from 'os'
import * as path from 'path'
import { VisualizerPanel } from './webview-provider'
import { JsonlEventSource } from './event-source'
import { WebviewToExtensionMessage } from './protocol'
import { startClaudeRuntime } from './claude-runtime'
import { startCodexRuntime } from './codex-runtime'
import { codexHome } from './codex-session-watcher'
import { WindowOwnership, createDefaultOwnershipPlatform } from './window-ownership'
import { promptHookSetupIfNeeded, configureClaudeHooks, isDisable1MContext } from './hooks-config'
import { createLogger } from './logger'
import { installCodexShim, powershellRunsScripts } from './codex-cli-shim'
import type { AgentRuntime, AgentRuntimeMode, RuntimeScope } from './session-runtime'
import type { SessionScope } from './protocol'

const log = createLogger('Extension')

type ConfiguredRuntimeMode = AgentRuntimeMode | 'auto'

let eventSource: JsonlEventSource | undefined
let runtimes: AgentRuntime[] = []
let ownership: WindowOwnership | undefined
/** The scope last posted to the panel, to post only changes. */
let postedScope = ''

/** codexCandidates: the Codex threads of this workspace the Codex runtime
 *  hasn't attached, the only ones worth a lock probe. */
type WindowOwnershipFactory = (context: vscode.ExtensionContext, codexCandidates: () => string[]) => WindowOwnership

/** The window's roots: the extension host, which runs the Claude Code and
 *  Codex extensions' agent processes, and each integrated terminal's shell.
 *  Read afresh every time: VS Code swaps a terminal's processId when it
 *  relaunches the shell, without an event. A pid that doesn't resolve in time
 *  (no process yet, or an extension terminal) is left out. */
export async function readWindowRoots(
  terminals: readonly { readonly processId: Thenable<number | undefined> }[],
  timeoutMs = 1000,
): Promise<number[]> {
  const pids = await Promise.all(terminals.map(t => new Promise<number | undefined>(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs)
    Promise.resolve(t.processId).then(
      pid => { clearTimeout(timer); resolve(pid) },
      () => { clearTimeout(timer); resolve(undefined) },
    )
  })))
  return [process.pid, ...pids.filter((pid): pid is number => typeof pid === 'number' && pid > 0)]
}

function createWindowOwnership(context: vscode.ExtensionContext, codexCandidates: () => string[]): WindowOwnership {
  const windowOwnership = new WindowOwnership({
    platform: createDefaultOwnershipPlatform(),
    roots: () => readWindowRoots(vscode.window.terminals),
    claudeSessionsDir: path.join(os.homedir(), '.claude', 'sessions'),
    codexLocksDir: path.join(codexHome(), 'thread-writer-locks'),
    codexCandidates,
  })
  // Terminal changes take effect now rather than on the next poll. The state
  // and shell integration events aren't in every supported VS Code version.
  const refresh = (): void => { void windowOwnership.refresh() }
  const terminalEvents = vscode.window as Partial<Record<
    'onDidOpenTerminal' | 'onDidCloseTerminal' | 'onDidChangeTerminalState' | 'onDidChangeTerminalShellIntegration',
    (listener: () => void) => vscode.Disposable
  >>
  for (const event of ['onDidOpenTerminal', 'onDidCloseTerminal', 'onDidChangeTerminalState', 'onDidChangeTerminalShellIntegration'] as const) {
    const subscribe = terminalEvents[event]
    if (typeof subscribe === 'function') context.subscriptions.push(subscribe.call(vscode.window, refresh))
  }
  return windowOwnership
}

let ownershipFactory: WindowOwnershipFactory = createWindowOwnership

/** Tests replace the OS-backed ownership with one over fixture sessions. */
export function setWindowOwnershipFactoryForTests(factory: WindowOwnershipFactory | undefined): void {
  ownershipFactory = factory ?? createWindowOwnership
}

function readConfiguredMode(): ConfiguredRuntimeMode {
  const raw = vscode.workspace.getConfiguration('agentVisualizer').get<string>('runtime', 'auto')
  return raw === 'claude' || raw === 'codex' ? raw : 'auto'
}

interface StartRuntimesResult {
  runtimes: AgentRuntime[]
  failures: AgentRuntimeMode[]
}

async function startRuntimes(
  mode: ConfiguredRuntimeMode,
  context: vscode.ExtensionContext,
  scope: RuntimeScope,
): Promise<StartRuntimesResult> {
  const runtimes: AgentRuntime[] = []
  const failures: AgentRuntimeMode[] = []
  if (mode === 'claude' || mode === 'auto') {
    log.info('Starting Claude runtime...')
    try { runtimes.push(await startClaudeRuntime(context, scope)) }
    catch (err) { log.error('Claude runtime failed to start:', err); failures.push('claude') }
  }
  if (mode === 'codex' || mode === 'auto') {
    log.info('Starting Codex runtime...')
    try { runtimes.push(startCodexRuntime(context, scope)) }
    catch (err) { log.error('Codex runtime failed to start:', err); failures.push('codex') }
  }
  return { runtimes, failures }
}

/** Plain `codex` in this window's terminals runs `codex --no-daemon`, whose
 *  threads trace back to the terminal; daemon threads can't be tied to a
 *  window. VS Code applies this to terminals it starts from now on (and keeps
 *  it across restarts); terminals already open need a relaunch. */
function applyCodexShim(context: vscode.ExtensionContext, enabled: boolean): void {
  const collection = context.environmentVariableCollection
  if (!collection) return
  if (!enabled) { collection.clear(); return }
  try {
    const dir = installCodexShim(path.join(context.globalStorageUri.fsPath, 'codex-cli'))
    // PowerShell's wrapper only where scripts may run (checked in the
    // background; until then the last answer stands).
    if (process.platform === 'win32') {
      powershellRunsScripts(dir)
        .then(policy => {
          // Unknown (slow or broken host): keep the current state rather than
          // drop every window's PowerShell wrapper.
          if (policy !== 'unknown') installCodexShim(dir, process.platform, { powershellScripts: policy === 'allowed' })
          else log.info('Could not tell whether PowerShell runs scripts; keeping the codex wrappers as they are')
        })
        .catch(err => log.warn('Could not check whether PowerShell runs scripts:', err))
    }
    collection.description = 'Agent Flow: `codex` runs with --no-daemon so its sessions show in this window'
    // Also re-applied once shell integration starts, so a profile or rc file
    // that rebuilds PATH (nvm, fnm, path_helper) can't put the real codex first.
    collection.prepend('PATH', dir + path.delimiter, { applyAtProcessCreation: true, applyAtShellIntegration: true })
  } catch (err) {
    log.warn('Could not install the codex --no-daemon wrapper:', err)
    collection.clear()
  }
}

export async function activate(context: vscode.ExtensionContext) {
  log.info('Extension activated')

  const mode = readConfiguredMode()
  log.info(`Runtime mode: ${mode}`)
  // Not awaited: until the first answer every session counts as not this
  // window's, and the change rescans the watchers.
  const windowOwnership = ownershipFactory(context, () => runtimes.flatMap(r => r.codexCandidates?.() ?? []))
  ownership = windowOwnership
  const scope: RuntimeScope = { ownership: windowOwnership, onChange: () => postScope() }
  const { runtimes: started, failures } = await startRuntimes(mode, context, scope)
  runtimes = started
  // Subscribed after the runtimes, so their rescans run first and the posted
  // counts are current.
  windowOwnership.onDidChange(() => postScope())
  windowOwnership.start()
  log.info(`Active runtimes: ${runtimes.map(r => r.mode).join(', ') || 'none'}`)
  applyCodexShim(context, runtimes.some(r => r.mode === 'codex'))

  // Surface startup failures to the user — the log-only path leaves them
  // staring at a "disconnected" visualizer with no explanation.
  if (runtimes.length === 0 && failures.length > 0) {
    vscode.window.showWarningMessage(
      `Agent Visualizer: ${failures.join(' and ')} runtime${failures.length > 1 ? 's' : ''} failed to start. See the extension logs (Help > Toggle Developer Tools) for details.`,
    )
  } else if (failures.length > 0) {
    log.info(`Partial startup — ${failures.join(', ')} failed but ${runtimes.map(r => r.mode).join(', ')} active`)
  }

  // Runtimes start once per activation, so a changed setting needs a reload.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('agentVisualizer.runtime')) { return }
      const choice = await vscode.window.showInformationMessage(
        'Agent Visualizer: reload the window to apply the new runtime setting.', 'Reload Window',
      )
      if (choice === 'Reload Window') {
        vscode.commands.executeCommand('workbench.action.reloadWindow')
      }
    }),
  )

  // ─── Commands ──────────────────────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand('agentVisualizer.open', () => {
      const panel = VisualizerPanel.create(context.extensionUri, vscode.ViewColumn.One)
      wirePanel(panel)
      promptHookSetupIfNeededForClaude(context)
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('agentVisualizer.openToSide', () => {
      const panel = VisualizerPanel.create(context.extensionUri, vscode.ViewColumn.Beside)
      wirePanel(panel)
      promptHookSetupIfNeededForClaude(context)
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('agentVisualizer.connectToAgent', async () => {
      const choice = await vscode.window.showQuickPick(
        [
          { label: '$(radio-tower) Claude Code Hooks', description: 'Auto-configure hooks for live streaming', value: 'hooks' },
          { label: '$(file) Watch JSONL File', description: 'Watch a file for agent events', value: 'jsonl' },
          { label: '$(play) Mock Data', description: 'Use built-in demo scenario', value: 'mock' },
        ],
        { placeHolder: 'Select event source' },
      )

      if (!choice) { return }

      if (choice.value === 'hooks') {
        await configureClaudeHooks()
      } else if (choice.value === 'jsonl') {
        const fileUri = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          filters: { 'JSONL Files': ['jsonl', 'json', 'ndjson'] },
          title: 'Select agent event log file',
        })

        if (fileUri?.[0]) {
          connectToJsonl(fileUri[0].fsPath, context)
        }
      } else if (choice.value === 'mock') {
        const panel = VisualizerPanel.getCurrent()
        if (panel) {
          panel.postMessage({ type: 'config', config: { mode: 'replay', autoPlay: true, showMockData: true } })
        }
      }
    }),
  )

  context.subscriptions.push(
    vscode.commands.registerCommand('agentVisualizer.configureHooks', async () => {
      await configureClaudeHooks()
    }),
  )

  // ─── Serializer (restore panel on VS Code restart) ─────────────────────────

  vscode.window.registerWebviewPanelSerializer(VisualizerPanel.viewType, {
    async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel) {
      const panel = VisualizerPanel.revive(webviewPanel, context.extensionUri)
      wirePanel(panel)
    },
  })
}

/** Only prompt for Claude hook setup if a Claude runtime is active —
 *  otherwise a Codex-only user would see an irrelevant prompt. */
function promptHookSetupIfNeededForClaude(context: vscode.ExtensionContext): void {
  if (runtimes.some(r => r.mode === 'claude')) {
    promptHookSetupIfNeeded(context)
  }
}

function collectActiveSessions(): ReturnType<AgentRuntime['watcher']['getActiveSessions']> {
  const all: ReturnType<AgentRuntime['watcher']['getActiveSessions']> = []
  for (const r of runtimes) all.push(...r.watcher.getActiveSessions())
  return all
}

function replaySessions(sessionIds: string[]): void {
  for (const r of runtimes) {
    const ownIds = r.watcher.getActiveSessions()
      .map(s => s.id)
      .filter(id => sessionIds.includes(id))
    if (ownIds.length > 0) r.watcher.replaySessionStart(ownIds)
  }
}

/** Scope of each running runtime: Claude and Codex ownership are determined
 *  separately, so one can be unavailable while the other works. */
function currentScope(): SessionScope {
  const scope: SessionScope = { hiddenDaemonCodex: 0 }
  for (const r of runtimes) {
    scope[r.mode] = ownership ? ownership.state(r.mode) : { status: 'unavailable', reason: 'Not started' }
    scope.hiddenDaemonCodex += r.hiddenDaemonSessions?.() ?? 0
  }
  return scope
}

/** Tell a ready panel which sessions it is limited to, when that changes. */
function postScope(force = false): void {
  const panel = VisualizerPanel.getCurrent()
  if (!panel || !panel.isReady) return
  const scope = currentScope()
  const key = JSON.stringify(scope)
  if (!force && key === postedScope) return
  postedScope = key
  panel.postMessage({ type: 'config', config: { scope } })
}

function combinedConnectionStatus(): string {
  if (runtimes.length === 0) return 'disconnected'
  return runtimes.map(r => r.connectionStatus()).join(' + ')
}

function wirePanel(panel: VisualizerPanel): void {
  if (panel.isWired) { return }
  panel.markWired()
  let readyHandled = false
  panel.onCommand((message: WebviewToExtensionMessage) => {
    switch (message.type) {
      case 'ready':
        if (readyHandled) { return }
        readyHandled = true
        log.info('Webview ready')
        // Allow events to flow before replay — replay emits through the
        // same onEvent listener, and it's synchronous so no live events
        // can interleave. Events before this point were gated (dropped),
        // and replayExistingContent covers them from the JSONL file.
        panel.markReady()
        // Clear stale webview state from any previous panel instance
        panel.postMessage({ type: 'reset', reason: 'panel-reopened' })
        // Send environment-derived config (e.g. CLAUDE_CODE_DISABLE_1M_CONTEXT)
        if (isDisable1MContext()) {
          panel.postMessage({ type: 'config', config: { disable1MContext: true } })
        }
        // Lets the panel show when a runtime is switched off, so a session it
        // is not watching doesn't just silently fail to appear.
        panel.postMessage({ type: 'config', config: { runtimes: runtimes.map(r => r.mode) } })
        // Only sessions started from this window are shown; say when that
        // can't be determined, or when Codex CLI sessions are hidden.
        postScope(true)
        // Report current connection status and replay active sessions
        // Send session list FIRST so the webview selects a session
        // before replay events arrive (otherwise they have no selected
        // session to match and are only buffered, not delivered).
        const sessions = collectActiveSessions()
        if (sessions.length > 0) {
          panel.postMessage({ type: 'session-list', sessions })
          replaySessions(sessions.map(s => s.id))
        }
        panel.setConnectionStatus('watching', combinedConnectionStatus())
        break

      case 'request-connect':
        vscode.commands.executeCommand('agentVisualizer.connectToAgent')
        break

      case 'request-disconnect':
        disconnectEventSource()
        panel.setConnectionStatus('disconnected', '')
        break

      case 'open-file':
        handleOpenFile(message.filePath, message.line)
        break

      case 'log': {
        const webviewLog = createLogger('Webview')
        const logFn = message.level === 'error' ? webviewLog.error
          : message.level === 'warn' ? webviewLog.warn
          : webviewLog.info
        logFn(message.message)
        break
      }
    }
  })
}

// ─── JSONL Connection ──────────────────────────────────────────────────────

function connectToJsonl(filePath: string, context: vscode.ExtensionContext): void {
  disconnectEventSource()

  eventSource = new JsonlEventSource(filePath)
  context.subscriptions.push(eventSource)

  const panel = VisualizerPanel.getCurrent()
  if (!panel) { return }

  eventSource.onEvent((event) => {
    panel.sendEvent(event)
  })

  eventSource.onStatus((status) => {
    panel.setConnectionStatus(
      status === 'connected' ? 'watching' : 'disconnected',
      filePath,
    )
  })

  eventSource.start()
}

function disconnectEventSource(): void {
  if (eventSource) {
    eventSource.dispose()
    eventSource = undefined
  }
}

// ─── File Handlers ────────────────────────────────────────────────────────

async function handleOpenFile(filePath: string, line?: number): Promise<void> {
  try {
    const uri = vscode.Uri.file(filePath)
    const doc = await vscode.workspace.openTextDocument(uri)
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: false,
    })
    if (line && line > 0) {
      const pos = new vscode.Position(line - 1, 0)
      editor.selection = new vscode.Selection(pos, pos)
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
    }
  } catch (err) {
    log.error(`Failed to open file: ${filePath}`, err)
  }
}

export function deactivate(): void {
  disconnectEventSource()
  for (const r of runtimes) r.dispose()
  runtimes = []
  // Ends the platform helper process.
  ownership?.dispose()
  ownership = undefined
  postedScope = ''
}
