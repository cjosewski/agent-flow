/**
 * Codex runtime.
 *
 * Codex has no hook mechanism (unlike Claude Code) — its only event source is
 * the rollout JSONL file. This runtime wires CodexSessionWatcher to the
 * visualizer panel and reports a connection status reflecting the watch root.
 */

import * as vscode from 'vscode'
import * as os from 'os'
import { CodexSessionWatcher } from './codex-session-watcher'
import { createLogger } from './logger'
import { wireWatcherToPanel } from './session-runtime'
import type { AgentRuntime, RuntimeScope } from './session-runtime'

const log = createLogger('CodexRuntime')

export function startCodexRuntime(context: vscode.ExtensionContext, scope: RuntimeScope): AgentRuntime {
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null
  const watcher = new CodexSessionWatcher(workspace)
  context.subscriptions.push(watcher)

  // Only threads written by a process of this window. Installed before
  // start(): the first scan attaches synchronously.
  const { ownership } = scope
  watcher.setSessionFilter(id => ownership.isCodexThreadOwned(id))
  const ownershipSub = ownership.onDidChange(() => watcher.rescan())
  // Rejected threads are the only ones whose locks are probed: a new one is
  // probed now rather than on the next poll, and the daemon notice's count
  // follows the set as threads are rejected, attached or age out.
  const hiddenSub = watcher.onHiddenSessionsChange(() => {
    void ownership.refresh()
    scope.onChange()
  })
  const codexCandidates = (): string[] => watcher.hiddenSessionIds()
  const hiddenDaemonSessions = (): number => {
    const daemon = ownership.daemonThreadIds()
    return watcher.hiddenSessionIds().filter(id => daemon.has(id)).length
  }

  const wiring = wireWatcherToPanel(watcher, {
    sessionLabelPrefix: 'Codex',
  })

  watcher.start()

  const homeLabel = process.env.CODEX_HOME
    ? process.env.CODEX_HOME.replace(os.homedir(), '~')
    : '~/.codex'

  const connectionStatus = (): string => `Codex session watcher (${homeLabel})`

  const dispose = (): void => { hiddenSub.dispose(); ownershipSub.dispose(); wiring.dispose(); watcher.dispose() }

  log.info(`Codex runtime started (home: ${homeLabel})`)

  return { mode: 'codex', watcher, connectionStatus, hiddenDaemonSessions, codexCandidates, dispose }
}
