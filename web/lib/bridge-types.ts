/**
 * Shared types for the VS Code bridge protocol.
 *
 * These types mirror extension/src/protocol.ts and are kept separate
 * to avoid cross-project imports. When updating these, also update
 * the canonical definitions in extension/src/protocol.ts.
 */

export interface AgentEvent {
  time: number
  type: string
  payload: Record<string, unknown>
  sessionId?: string
}

export interface SessionInfo {
  id: string
  label: string
  status: 'active' | 'completed'
  startTime: number
  lastActivityTime: number
}

export type ConnectionStatus = 'connected' | 'disconnected' | 'watching'

/** The panel shows only sessions started from its VS Code window. */
export interface SessionScopeState {
  /** 'unavailable': which of the runtime's sessions are this window's can't be
   *  determined, so no new one is shown (ones already shown stay). */
  status: 'pending' | 'ok' | 'unavailable'
  reason?: string
}

/** Per running runtime; a runtime that isn't running has no entry. */
export interface SessionScope {
  claude?: SessionScopeState
  codex?: SessionScopeState
  /** Codex CLI sessions in this workspace hidden because the shared Codex
   *  daemon runs them. */
  hiddenDaemonCodex: number
}
