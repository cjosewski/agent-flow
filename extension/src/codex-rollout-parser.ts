/**
 * Parser for Codex rollout JSONL files at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *
 * Codex writes five top-level record types. This parser handles all of them:
 *
 *   session_meta  — first line; carries cwd, cli_version, session id, base
 *                   instructions (system prompt)
 *   turn_context  — per turn; carries the authoritative model id for that turn
 *                   plus approval/sandbox policy. May change mid-session.
 *   response_item — OpenAI Responses API-shaped turn data: messages, function
 *                   calls, function call outputs, custom tool calls, reasoning
 *   event_msg     — Codex lifecycle events: task_started/complete, token_count,
 *                   agent_reasoning (plaintext thinking), exec_command_end, etc.
 *   compacted     — auto-compaction marker with replacement_history
 *
 * Dedup strategy:
 *   Messages     — emitted from response_item.message only. event_msg's
 *                   agent_message / user_message are mirrors of the response_item
 *                   content (sometimes imperfect for user messages) and are
 *                   skipped. System-injected user content (IDE context,
 *                   subagent notifications) is filtered.
 *   Reasoning    — emitted from event_msg.agent_reasoning only. response_item's
 *                   reasoning payload carries encrypted_content + summary[] and
 *                   isn't useful for display.
 *   Tool results — response items carry direct tool results. CommandExecution
 *                   items also expose shell calls nested in Codex App tools.
 *                   Match command IDs to suppress mirrored completions.
 *
 * Collaboration calls and notifications in the parent's rollout identify its
 * children. Keep their lifecycle separate from that of an individual tool call.
 */

import { AgentEvent, emitSubagentSpawn } from './protocol'
import {
  ORCHESTRATOR_NAME, HASH_PREFIX_MAX, MESSAGE_MAX, PREVIEW_MAX, RESULT_MAX,
  SYSTEM_PROMPT_BASE_TOKENS, SYSTEM_CONTENT_PREFIXES, ARGS_MAX,
} from './constants'
import {
  summarizeInput, summarizeResult, extractInputData, extractFilePath,
  buildDiscovery, detectError,
} from './tool-summarizer'
import { estimateTokenCost, estimateTokensFromText } from './token-estimator'
import { createLogger } from './logger'

const log = createLogger('CodexRolloutParser')

// ─── State ─────────────────────────────────────────────────────────────────

export interface CodexContextBreakdown {
  systemPrompt: number
  userMessages: number
  toolResults: number
  reasoning: number
  subagentResults: number
}

export interface PendingCodexToolCall {
  name: string
  args: string
  startTime: number
  filePath?: string
  target?: string
  spawnObserved?: boolean
  nestedCommand?: boolean
}

export interface CodexRolloutState {
  /** Model id from the most recent turn_context. Authoritative. */
  model: string | null
  /** Cwd from session_meta, updated by turn_context. */
  cwd: string | null
  /** Label for the session (set from first non-system user message). */
  label: string | null
  /** Pending tool calls, keyed by call_id. */
  pendingToolCalls: Map<string, PendingCodexToolCall>
  completedCommandIds: Set<string>
  /** Content hashes of already-emitted messages (for dedup across replays). */
  seenMessageHashes: Set<string>
  /** Running token breakdown. */
  contextBreakdown: CodexContextBreakdown
  /** Orchestrator agent_spawn emitted flag. */
  spawnEmitted: boolean
  turnId: string | null
  turnEnded: boolean
  completed: boolean
  liveChildren: Set<string>
  /** Last emitted model id, so we only emit model_detected when it changes. */
  lastEmittedModel: string | null
  /** Authoritative total tokens from the last event_msg.token_count, if any. */
  lastReportedTokens: number | null
  /** Authoritative model_context_window from event_msg.token_count, if any. */
  reportedContextWindow: number | null
}

export function createCodexRolloutState(): CodexRolloutState {
  return {
    model: null,
    cwd: null,
    label: null,
    pendingToolCalls: new Map(),
    completedCommandIds: new Set(),
    seenMessageHashes: new Set(),
    contextBreakdown: {
      systemPrompt: SYSTEM_PROMPT_BASE_TOKENS,
      userMessages: 0,
      toolResults: 0,
      reasoning: 0,
      subagentResults: 0,
    },
    spawnEmitted: false,
    turnId: null,
    turnEnded: false,
    completed: false,
    liveChildren: new Set(),
    lastEmittedModel: null,
    lastReportedTokens: null,
    reportedContextWindow: null,
  }
}

// ─── Delegate ──────────────────────────────────────────────────────────────

export interface CodexParserDelegate {
  /** Emit an agent event (sessionId is attached by the watcher, not here). */
  emit(event: AgentEvent): void
  /** Elapsed seconds since the session started. */
  elapsed(): number
  /** Called when a session label is derived from the first user message. */
  setLabel?(label: string): void
  setActive?(active: boolean): void
}

// ─── Record shapes (structural typing, all fields optional) ────────────────

interface RolloutRecord {
  type?: string
  payload?: unknown
  timestamp?: string
}

interface MessageContent {
  type?: string
  text?: string
}

interface MessagePayload {
  id?: string
  role?: string
  content?: MessageContent[] | string
}

interface FunctionCallPayload {
  name?: string
  arguments?: string
  call_id?: string
}

interface FunctionCallOutputPayload {
  call_id?: string
  output?: string | MessageContent[] | { output?: string; metadata?: unknown }
}

interface CustomToolCallPayload {
  name?: string
  input?: string
  call_id?: string
}

interface WebSearchCallPayload {
  status?: string
  action?: { type?: string; query?: string }
}

interface SessionMetaPayload {
  id?: string
  cwd?: string
  cli_version?: string
  base_instructions?: { text?: string }
}

interface TurnContextPayload {
  model?: string
  cwd?: string
  personality?: string
}

interface CompactedPayload {
  message?: string
  replacement_history?: Array<{ type?: string; role?: string; content?: MessageContent[] | string }>
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object'
}

/** Flatten message content into a single trimmed string. */
function flattenContent(content: MessageContent[] | string | undefined): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.map(c => String(c?.text || '')).join('').trim()
}

/** Markers identifying Codex-injected user messages that contain no real user prompt. */
const CODEX_PURE_INJECTION_PREFIXES = [
  '# AGENTS.md instructions for', // project-level instructions
  '# AGENTS.md instructions\n',   // Codex App project instructions
  '<environment_context>',         // per-turn environment metadata
  '<turn_aborted>',                // interruption marker
  '<subagent_notification>',
]

/** Marker the Codex IDE wrapper places before the actual user prompt. */
const CODEX_REQUEST_MARKER = '## My request for Codex:'

/**
 * Extract the real user-authored text from a Codex user message.
 *
 * Codex's IDE wrapper inlines open tabs, active file, diagnostics, etc.
 * before the user's actual request, separated by a "## My request for Codex:"
 * header. For pure injections (AGENTS.md, env context, aborts) we return null
 * so the caller skips the message entirely.
 *
 * Returns null for pure injections, the extracted prompt for wrapped messages,
 * or the original text (trimmed) otherwise.
 */
function extractCodexUserText(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (SYSTEM_CONTENT_PREFIXES.some(p => text.startsWith(p))) return null
  if (CODEX_PURE_INJECTION_PREFIXES.some(p => text.startsWith(p))) return null
  if (text.startsWith('# Context from my IDE setup:')) {
    const idx = text.indexOf(CODEX_REQUEST_MARKER)
    if (idx < 0) return null // IDE context with no request — skip
    return text.slice(idx + CODEX_REQUEST_MARKER.length).trim() || null
  }
  return text
}

/** Parse tool-call arguments — Codex encodes them as a JSON string. */
function parseArgsJson(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return isRecord(parsed) ? parsed : undefined
  } catch { return undefined }
}

function readToolOutput(raw: FunctionCallOutputPayload['output'], shell: boolean): { text: string; exitCode?: number } {
  const content = Array.isArray(raw) ? raw.map(part => part?.text).filter(Boolean).join('\n') : raw
  const envelope = typeof content === 'string' ? parseArgsJson(content) : content
  if (envelope && typeof envelope.output === 'string') {
    const meta = envelope.metadata
    return { text: envelope.output, exitCode: isRecord(meta) && typeof meta.exit_code === 'number' ? meta.exit_code : undefined }
  }
  const text = typeof content === 'string' ? content : ''
  // Unified exec also serializes metadata as a text header before stdout.
  // Match only the header so command output cannot set its own exit status.
  if (shell) {
    const header = /^(?:Chunk ID: [^\r\n]+\r?\n)?Wall time: [^\r\n]+\r?\nProcess exited with code (-?\d+)\r?\n(?:Original token count: \d+\r?\n)?(?:Final output|Output):(?:\r?\n|$)/.exec(text)
    if (header) return { text: text.slice(header[0].length), exitCode: Number(header[1]) }
  }
  return { text }
}

/** Decode the writer's argv even when replay runs on a different OS. */
function commandText(argv: unknown): string {
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string')) return ''
  const shell = argv[0].split(/[\\/]/).pop()?.toLowerCase() ?? ''
  let flag: RegExp | undefined
  if (/^(?:pwsh|powershell)(?:\.exe)?$/.test(shell)) flag = /^-(?:command|c)$/i
  else if (/^(?:sh|bash|dash|zsh|ksh|fish)(?:\.exe)?$/.test(shell)) flag = /^-[a-z]*c$/
  else if (/^cmd(?:\.exe)?$/.test(shell)) flag = /^\/c$/i
  const index = flag ? argv.findIndex((arg, i) => i > 0 && flag.test(arg)) : -1
  if (index >= 0 && index === argv.length - 2) return argv[index + 1]
  return argv.map(arg => !arg || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg).join(' ')
}

/** Pull the first "*** Update File: /path" line out of an apply_patch body. */
function extractPatchFilePath(patch: string): string | undefined {
  const m = patch.match(/^\*\*\* (?:Update File|Add File|Delete File):\s*(.+)$/m)
  return m ? m[1].trim() : undefined
}

// ─── Parser ────────────────────────────────────────────────────────────────

export class CodexRolloutParser {
  private readonly delegate: CodexParserDelegate
  private recordTime?: number

  constructor(delegate: CodexParserDelegate, private readonly startTime?: number) {
    this.delegate = { ...delegate, elapsed: () => this.recordTime ?? delegate.elapsed() }
  }

  /** Parse a single JSONL line. Silently skips unparseable/unknown lines. */
  processLine(line: string, state: CodexRolloutState): void {
    const trimmed = line.trim()
    if (!trimmed) return

    let record: RolloutRecord
    try { record = JSON.parse(trimmed) as RolloutRecord }
    catch { return /* partial line at file tail; resume on next read */ }

    if (!isRecord(record)) return
    const timestamp = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
    if (this.startTime !== undefined && Number.isFinite(timestamp)) {
      this.recordTime = Math.max(0, (timestamp - this.startTime) / 1000)
    }
    try { this.processRecord(record, state) }
    finally { this.recordTime = undefined }
  }

  private processRecord(record: RolloutRecord, state: CodexRolloutState): void {
    this.ensureSpawned(state)
    // Legacy rollouts and long-running commands can grow again after an idle
    // timeout without a new task_started. A trailing token count is not work.
    if (state.completed && !state.turnEnded && record.type === 'response_item') this.resume(state)

    switch (record.type) {
      case 'session_meta':
        return this.handleSessionMeta(record.payload as SessionMetaPayload, state)
      case 'turn_context':
        return this.handleTurnContext(record.payload as TurnContextPayload, state)
      case 'response_item':
        return this.handleResponseItem(record.payload, state)
      case 'event_msg':
        return this.handleEventMsg(record.payload, state)
      case 'compacted':
        return this.handleCompacted(record.payload as CompactedPayload, state)
      // Ignore unknown types (forward-compatible).
    }
  }

  // ─── Orchestrator lifecycle ──────────────────────────────────────────────

  private ensureSpawned(state: CodexRolloutState): void {
    if (state.spawnEmitted) return
    state.spawnEmitted = true
    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'agent_spawn',
      payload: { name: ORCHESTRATOR_NAME, isMain: true, task: state.label ?? 'Codex session', runtime: 'codex',
        ...(state.model ? { model: state.model } : {}) },
    })
  }

  resume(state: CodexRolloutState): void {
    state.turnEnded = false
    if (!state.completed) return
    state.completed = false
    this.delegate.setActive?.(true)
    state.spawnEmitted = false
    this.ensureSpawned(state)
    this.emitContextUpdate(state)
    for (const id of state.liveChildren) {
      emitSubagentSpawn(this.delegate, this.childParent(id), id, id)
    }
    for (const [toolUseId, call] of state.pendingToolCalls) {
      this.delegate.emit({ time: this.delegate.elapsed(), type: 'tool_call_start',
        payload: { agent: ORCHESTRATOR_NAME, toolUseId, tool: call.name, args: call.args } })
    }
  }

  complete(state: CodexRolloutState): void {
    if (state.completed) return
    state.completed = true
    if (state.turnEnded) {
      // An aborted turn leaves calls with no output. Close them here: the
      // watcher shows a finished turn as idle, which closes nothing itself.
      for (const [toolUseId, call] of state.pendingToolCalls) {
        this.delegate.emit({ time: this.delegate.elapsed(), type: 'tool_call_end',
          payload: { agent: ORCHESTRATOR_NAME, tool: call.name, toolUseId, result: 'Interrupted', tokenCost: 0 } })
      }
      state.pendingToolCalls.clear()
    }
    this.delegate.emit({ time: this.delegate.elapsed(), type: 'agent_complete',
      payload: { name: ORCHESTRATOR_NAME, sessionEnd: true } })
    this.delegate.setActive?.(false)
  }

  // ─── session_meta ────────────────────────────────────────────────────────

  private handleSessionMeta(payload: SessionMetaPayload | undefined, state: CodexRolloutState): void {
    if (!payload) return
    if (typeof payload.cwd === 'string') state.cwd = payload.cwd
    // Estimate system-prompt tokens from base_instructions if present
    const sys = payload.base_instructions?.text
    if (typeof sys === 'string' && sys.length > 0) {
      state.contextBreakdown.systemPrompt = Math.max(
        estimateTokensFromText(sys),
        SYSTEM_PROMPT_BASE_TOKENS,
      )
    }
    this.emitContextUpdate(state)
  }

  // ─── turn_context ────────────────────────────────────────────────────────

  private handleTurnContext(payload: TurnContextPayload | undefined, state: CodexRolloutState): void {
    if (!payload) return
    if (typeof payload.cwd === 'string') state.cwd = payload.cwd
    if (typeof payload.model === 'string' && payload.model !== state.lastEmittedModel) {
      state.model = payload.model
      state.lastEmittedModel = payload.model
      this.delegate.emit({
        time: this.delegate.elapsed(),
        type: 'model_detected',
        payload: { agent: ORCHESTRATOR_NAME, model: payload.model },
      })
    }
  }

  // ─── response_item ───────────────────────────────────────────────────────

  private handleResponseItem(payload: unknown, state: CodexRolloutState): void {
    if (!isRecord(payload)) return
    const itemType = payload.type
    switch (itemType) {
      case 'message':
        return this.handleMessage(payload as MessagePayload, state)
      case 'function_call':
        return this.handleFunctionCall(payload as FunctionCallPayload, state)
      case 'function_call_output':
        return this.handleFunctionCallOutput(payload as FunctionCallOutputPayload, state)
      case 'custom_tool_call':
        return this.handleCustomToolCall(payload as CustomToolCallPayload, state)
      case 'custom_tool_call_output':
        return this.handleFunctionCallOutput(payload as FunctionCallOutputPayload, state)
      case 'web_search_call':
        return this.handleWebSearchCall(payload as WebSearchCallPayload)
      // `reasoning` items carry encrypted_content + a short summary; we emit
      // plaintext reasoning from event_msg.agent_reasoning instead.
    }
  }

  private handleMessage(payload: MessagePayload, state: CodexRolloutState): void {
    const role = payload.role
    if (role !== 'user' && role !== 'assistant') return // skip 'developer' and other injected roles

    // The App can put project instructions, environment and user text in
    // separate blocks of one message. Only the user-authored blocks label it.
    const blocks = Array.isArray(payload.content)
      ? payload.content.map(c => c?.text).filter((text): text is string => typeof text === 'string')
      : typeof payload.content === 'string' ? [payload.content] : []
    if (role === 'user') {
      for (const block of blocks) this.handleChildNotification(block, state)
    }
    const text = role === 'user'
      ? blocks.map(extractCodexUserText).filter(Boolean).join('\n')
      : flattenContent(payload.content)
    if (!text) return

    if (role === 'user') this.resume(state)

    const hash = payload.id ? `${role}:id:${payload.id}` : `${role}:${state.turnId ?? ''}:${text.slice(0, HASH_PREFIX_MAX)}`
    if (state.seenMessageHashes.has(hash)) return
    state.seenMessageHashes.add(hash)

    if (role === 'user') {
      state.contextBreakdown.userMessages += estimateTokensFromText(text)
      if (!state.label) {
        state.label = text.slice(0, PREVIEW_MAX)
        this.delegate.setLabel?.(state.label)
      }
    }

    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'message',
      payload: {
        agent: ORCHESTRATOR_NAME,
        role,
        content: text.slice(0, MESSAGE_MAX),
      },
    })
    this.emitContextUpdate(state)
  }

  private handleFunctionCall(payload: FunctionCallPayload, state: CodexRolloutState): void {
    const name = payload.name || 'unknown'
    const callId = payload.call_id
    if (!callId) return
    const args = parseArgsJson(payload.arguments)
    this.startFunctionCall(callId, name, args, state)
  }

  private startFunctionCall(callId: string, name: string, args: Record<string, unknown> | undefined, state: CodexRolloutState, nestedCommand = false): void {
    if (name === 'exec_command' && (state.completedCommandIds.has(callId) || state.pendingToolCalls.has(callId))) return
    const argsSummary = summarizeInput(name, args)
    const filePath = extractFilePath(args)

    state.pendingToolCalls.set(callId, {
      name, args: argsSummary, startTime: Date.now(), filePath, nestedCommand,
      target: typeof args?.id === 'string' ? args.id : typeof args?.target === 'string' ? args.target : undefined,
    })

    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'tool_call_start',
      payload: {
        agent: ORCHESTRATOR_NAME,
        tool: name,
        toolUseId: callId,
        args: argsSummary,
        preview: `${name}: ${argsSummary}`.slice(0, PREVIEW_MAX),
        inputData: extractInputData(name, args ?? {}),
      },
    })
  }

  private handleFunctionCallOutput(payload: FunctionCallOutputPayload, state: CodexRolloutState): void {
    const callId = payload.call_id
    if (!callId) return
    const pending = state.pendingToolCalls.get(callId)
    if (!pending) return
    const output = readToolOutput(payload.output, pending.name === 'exec_command')
    this.finishToolCall(callId, output.text, state, output.exitCode)
  }

  private finishToolCall(callId: string, output: string, state: CodexRolloutState, exitCode?: number, failed?: boolean): void {
    const pending = state.pendingToolCalls.get(callId)
    if (!pending) return
    state.pendingToolCalls.delete(callId)

    if (pending.name === 'exec_command') state.completedCommandIds.add(callId)
    const resultSummary = summarizeResult(exitCode === undefined ? output : `Exit ${exitCode}${output ? '\n' + output : ''}`)
    // A nested command's output is already counted by its enclosing tool.
    const tokenCost = pending.nestedCommand ? 0 : estimateTokenCost(pending.name, output)
    state.contextBreakdown.toolResults += tokenCost

    const isError = exitCode === undefined ? failed ?? detectError(output) : exitCode !== 0
    const discovery = buildDiscovery(pending.name, pending.filePath, output)

    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'tool_call_end',
      payload: {
        agent: ORCHESTRATOR_NAME,
        tool: pending.name,
        toolUseId: callId,
        result: resultSummary,
        tokenCost,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(isError ? { isError: true, errorMessage: resultSummary } : {}),
        ...(discovery ? { discovery } : {}),
      },
    })
    if (!pending.nestedCommand) this.emitContextUpdate(state)
    this.handleCollaborationResult(pending, output, state)
  }

  private handleCustomToolCall(payload: CustomToolCallPayload, state: CodexRolloutState): void {
    const name = payload.name || 'unknown'
    const callId = payload.call_id
    if (!callId) return

    // Custom tool input is a raw string (e.g. the full apply_patch body), not JSON.
    const rawInput = typeof payload.input === 'string' ? payload.input : ''
    const argsSummary = name === 'apply_patch' ? summarizeInput(name, { patch: rawInput }) : rawInput.slice(0, ARGS_MAX)
    const filePath = name === 'apply_patch' ? extractPatchFilePath(rawInput) : undefined

    state.pendingToolCalls.set(callId, {
      name, args: argsSummary, startTime: Date.now(), filePath,
    })

    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'tool_call_start',
      payload: {
        agent: ORCHESTRATOR_NAME,
        tool: name,
        toolUseId: callId,
        args: argsSummary,
        preview: `${name}: ${argsSummary}`.slice(0, PREVIEW_MAX),
        inputData: extractInputData(name, { patch: rawInput }),
      },
    })
  }

  private handleWebSearchCall(payload: WebSearchCallPayload): void {
    const query = String(payload.action?.query || '')
    if (!query) return
    // Web search is self-contained — emit start + end together.
    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'tool_call_start',
      payload: {
        agent: ORCHESTRATOR_NAME,
        tool: 'WebSearch',
        args: query,
        preview: `WebSearch: ${query}`.slice(0, PREVIEW_MAX),
        inputData: { query },
      },
    })
    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'tool_call_end',
      payload: {
        agent: ORCHESTRATOR_NAME,
        tool: 'WebSearch',
        result: payload.status || 'completed',
        tokenCost: 0,
      },
    })
  }

  // ─── event_msg ───────────────────────────────────────────────────────────

  private handleEventMsg(payload: unknown, state: CodexRolloutState): void {
    if (!isRecord(payload)) return
    switch (payload.type) {
      case 'task_started':
      case 'turn_started':
        if (state.turnEnded || state.turnId !== payload.turn_id) state.completedCommandIds.clear()
        state.turnId = typeof payload.turn_id === 'string' ? payload.turn_id : null
        this.resume(state)
        return
      case 'task_complete':
      case 'turn_complete':
      case 'turn_aborted':
        if (state.turnId && payload.turn_id && state.turnId !== payload.turn_id) return
        state.turnEnded = true
        if (state.liveChildren.size === 0) this.complete(state)
        return
      case 'sub_agent_activity':
        return this.handleChildActivity(payload, state)
      case 'item_started':
      case 'item_completed':
        if (!isRecord(payload.item)) return
        if (payload.item.type === 'CommandExecution') {
          this.handleCommandItem(payload.item, payload.type === 'item_completed', state)
        } else if (payload.type === 'item_completed' && payload.item.type === 'SubAgentActivity') {
          this.handleChildActivity(payload.item, state)
        }
        return
      case 'collab_agent_spawn_end':
        this.markObservedSpawn(payload.call_id, state)
        return this.updateChild(payload.new_thread_id, payload.status, state, payload.prompt)
      case 'collab_waiting_end':
        if (isRecord(payload.statuses)) {
          for (const [id, status] of Object.entries(payload.statuses)) this.updateChild(id, status, state)
        }
        return
      case 'collab_close_end':
        return this.updateChild(payload.receiver_thread_id, 'shutdown', state)
      case 'agent_reasoning':
        return this.handleAgentReasoning(payload, state)
      case 'token_count':
        return this.handleTokenCount(payload, state)
      // Other event_msg types are either mirrors of response_item content
      // (agent_message, user_message, exec_command_end, patch_apply_end) or
      // metadata such as context_compacted, paired with a top-level compacted record.
    }
  }

  private handleCommandItem(item: Record<string, unknown>, completed: boolean, state: CodexRolloutState): void {
    const id = item.id
    if (typeof id !== 'string' || !id || state.completedCommandIds.has(id)) return
    if (state.completed && !state.turnEnded) this.resume(state)
    if (!state.pendingToolCalls.has(id)) {
      const cmd = commandText(item.command)
      if (!cmd) return
      this.startFunctionCall(id, 'exec_command', { cmd, workdir: item.cwd }, state, true)
    }
    if (!completed || item.status === 'in_progress') return
    const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined
    const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : ''
    this.finishToolCall(id, output, state, exitCode, item.status === 'failed' || item.status === 'declined' || item.status === 'interrupted')
  }

  private handleChildActivity(item: Record<string, unknown>, state: CodexRolloutState): void {
    if (item.kind === 'started') {
      this.markObservedSpawn(item.id ?? item.event_id, state)
      this.updateChild(item.agent_path, 'running', state)
    }
    if (item.kind === 'completed' || item.kind === 'interrupted') this.updateChild(item.agent_path, item.kind, state)
  }

  private markObservedSpawn(callId: unknown, state: CodexRolloutState): void {
    const call = typeof callId === 'string' ? state.pendingToolCalls.get(callId) : undefined
    if (call?.name === 'spawn_agent') call.spawnObserved = true
  }

  private handleChildNotification(text: string, state: CodexRolloutState): void {
    const match = text.trim().match(/^<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>$/)
    if (!match) return
    const notice = parseArgsJson(match[1])
    if (notice) this.updateChild(notice.agent_id, notice.status, state)
  }

  private handleCollaborationResult(call: PendingCodexToolCall, output: string, state: CodexRolloutState): void {
    // A wait timeout or a failed spawn has no child lifecycle transition.
    switch (call.name) {
      case 'spawn_agent': {
        if (call.spawnObserved) break
        const result = parseArgsJson(output)
        this.updateChild(result?.task_name ?? result?.agent_id, 'running', state, call.args)
        break
      }
      case 'wait':
      case 'wait_agent': {
        const statuses = parseArgsJson(output)?.status
        if (isRecord(statuses)) {
          for (const [id, status] of Object.entries(statuses)) this.updateChild(id, status, state)
        }
        break
      }
      case 'list_agents': {
        const agents = parseArgsJson(output)?.agents
        if (Array.isArray(agents)) {
          for (const agent of agents) {
            if (isRecord(agent) && agent.agent_name !== '/root') this.updateChild(agent.agent_name, agent.agent_status, state)
          }
        }
        break
      }
      case 'close_agent':
        if (parseArgsJson(output)?.previous_status !== undefined) this.updateChild(call.target, 'shutdown', state)
        break
      case 'followup_task':
        if (!output.trim() && call.target) {
          const child = call.target.startsWith('/') ? call.target : `/root/${call.target}`
          this.updateChild(child, 'running', state)
        }
        break
    }
  }

  private childParent(id: string): string {
    const path = id.slice(0, id.lastIndexOf('/'))
    return path.startsWith('/root/') ? path : ORCHESTRATOR_NAME
  }

  private updateChild(id: unknown, status: unknown, state: CodexRolloutState, task?: unknown): void {
    if (typeof id !== 'string' || !id) return
    const kind = typeof status === 'string' ? status : isRecord(status) ? Object.keys(status)[0] : undefined
    const parent = this.childParent(id)
    if (kind === 'running' || kind === 'pending_init') {
      if (state.liveChildren.has(id)) return
      state.liveChildren.add(id)
      emitSubagentSpawn(this.delegate, parent, id, typeof task === 'string' ? task.slice(0, PREVIEW_MAX) : id)
      return
    }
    if (!kind || !['completed', 'errored', 'shutdown', 'not_found', 'interrupted'].includes(kind)) return
    if (!state.liveChildren.delete(id)) return
    const summary = isRecord(status) && typeof status[kind] === 'string' ? status[kind] : kind
    this.delegate.emit({ time: this.delegate.elapsed(), type: 'subagent_return',
      payload: { parent, child: id, summary: summary.slice(0, RESULT_MAX) } })
    this.delegate.emit({ time: this.delegate.elapsed(), type: 'agent_complete', payload: { name: id } })
    if (state.turnEnded && state.liveChildren.size === 0) this.complete(state)
  }

  /** Codex reports authoritative token usage per turn. Prefer it over our
   *  text-length estimates whenever info is populated.
   *
   *  - `last_token_usage.input_tokens` = size of this turn's prompt = current
   *    context fill (what the gauge should show).
   *  - `total_token_usage.input_tokens` = cumulative across the session — used
   *    for billing, not context fill.
   *  - `model_context_window` = authoritative tokensMax for this model. */
  private handleTokenCount(payload: Record<string, unknown>, state: CodexRolloutState): void {
    const info = payload.info
    if (!isRecord(info)) return

    if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
      state.reportedContextWindow = info.model_context_window
    }

    const last = info.last_token_usage
    if (isRecord(last) && typeof last.input_tokens === 'number' && last.input_tokens > 0) {
      state.lastReportedTokens = last.input_tokens
      const reasoning = typeof last.reasoning_output_tokens === 'number' ? last.reasoning_output_tokens : 0
      // Re-slice the breakdown so it sums to the authoritative total.
      // Codex doesn't expose user/tool split, so bucket everything non-reasoning
      // under toolResults as a catch-all (systemPrompt is estimated from
      // base_instructions and kept constant).
      state.contextBreakdown.reasoning = reasoning
      state.contextBreakdown.userMessages = 0
      state.contextBreakdown.subagentResults = 0
      state.contextBreakdown.toolResults = Math.max(
        0,
        last.input_tokens - state.contextBreakdown.systemPrompt - reasoning,
      )
    }

    this.emitContextUpdate(state, { authoritative: true })
  }

  private handleAgentReasoning(payload: Record<string, unknown>, state: CodexRolloutState): void {
    const text = typeof payload.text === 'string' ? payload.text.trim() : ''
    if (!text) return

    const hash = `thinking:${text.slice(0, HASH_PREFIX_MAX)}`
    if (state.seenMessageHashes.has(hash)) return
    state.seenMessageHashes.add(hash)

    state.contextBreakdown.reasoning += estimateTokensFromText(text)
    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'message',
      payload: {
        agent: ORCHESTRATOR_NAME,
        role: 'thinking',
        content: text.slice(0, MESSAGE_MAX),
      },
    })
    this.emitContextUpdate(state)
  }

  // ─── compacted ───────────────────────────────────────────────────────────

  private handleCompacted(payload: CompactedPayload | undefined, state: CodexRolloutState): void {
    if (!payload) return
    // After compaction, the model's working context is limited to
    // replacement_history. Recompute userMessages/reasoning token totals
    // from that new baseline; keep systemPrompt.
    let userTokens = 0
    let toolResultTokens = 0
    for (const entry of payload.replacement_history ?? []) {
      if (entry?.role === 'user') {
        userTokens += estimateTokensFromText(flattenContent(entry.content))
      } else if (entry?.role === 'tool' || entry?.type === 'tool_result') {
        toolResultTokens += estimateTokensFromText(flattenContent(entry.content))
      }
    }
    state.contextBreakdown.userMessages = userTokens
    state.contextBreakdown.toolResults = toolResultTokens
    state.contextBreakdown.reasoning = 0
    state.contextBreakdown.subagentResults = 0
    // systemPrompt stays — it's the base instructions, still counted.
    this.emitContextUpdate(state)
    log.info('Context compacted — token breakdown reset from replacement_history')
  }

  // ─── Shared helpers ──────────────────────────────────────────────────────

  private emitContextUpdate(
    state: CodexRolloutState,
    opts: { authoritative?: boolean } = {},
  ): void {
    if (state.completed) return
    const bd = state.contextBreakdown
    const estimated = bd.systemPrompt + bd.userMessages + bd.toolResults + bd.reasoning + bd.subagentResults
    // Prefer the authoritative total from event_msg.token_count when available.
    const tokens = state.lastReportedTokens ?? estimated
    // Flag events where Codex just reported token_count so the UI can smooth
    // the estimate→authoritative transition instead of jumping. Non-authoritative
    // updates still ride on lastReportedTokens once it's been set, but the
    // breakdown itself is our estimate until the next token_count arrives.
    this.delegate.emit({
      time: this.delegate.elapsed(),
      type: 'context_update',
      payload: {
        agent: ORCHESTRATOR_NAME,
        tokens,
        breakdown: { ...bd },
        ...(state.reportedContextWindow ? { tokensMax: state.reportedContextWindow } : {}),
        ...(opts.authoritative ? { isAuthoritative: true } : {}),
      },
    })
  }
}
