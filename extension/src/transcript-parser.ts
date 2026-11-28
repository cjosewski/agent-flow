/**
 * Transcript parsing logic extracted from SessionWatcher.
 *
 * Parses JSONL transcript lines and emits AgentEvents via a delegate,
 * keeping the parsing logic decoupled from file-watching concerns.
 */

import * as path from 'path'
import {
  AgentEvent, PendingToolCall, WatchedSession,
  TranscriptEntry, ToolUseBlock, ToolResultBlock,
  emitSubagentSpawn,
} from './protocol'
import { readFileChunk } from './fs-utils'
import {
  PREVIEW_MAX, ARGS_MAX, RESULT_MAX, MESSAGE_MAX,
  SESSION_LABEL_MAX, SESSION_LABEL_TRUNCATED,
  CHILD_NAME_MAX,
  HASH_PREFIX_MAX,
  ORCHESTRATOR_NAME,
  FAILED_RESULT_MAX,
  SYSTEM_CONTENT_PREFIXES,
  generateSubagentFallbackName,
  resolveSubagentChildName,
} from './constants'
import { summarizeInput, summarizeResult, extractInputData, detectError, buildDiscovery } from './tool-summarizer'
import { estimateTokensFromContent, estimateTokensFromText } from './token-estimator'
import { createLogger } from './logger'

const log = createLogger('TranscriptParser')

export interface TranscriptParserDelegate {
  emit(event: AgentEvent, sessionId?: string): void
  elapsed(sessionId?: string): number
  getSession(sessionId: string): WatchedSession | undefined
  fireSessionLifecycle(event: { type: 'started' | 'ended' | 'updated'; sessionId: string; label: string }): void
  emitContextUpdate(agentName: string, session: WatchedSession, sessionId?: string): void
  /** Re-scan the session's subagents directory for not-yet-tailed transcripts.
   *  Used when a Workflow tool_result arrives, so nested files written after
   *  the last scan are picked up before their nodes are completed. */
  scanSubagents?(sessionId: string): void
  /** Whether a subagent with this name is on screen now. When provided, a new
   *  Agent/Task launch reusing a finished subagent's name gets its own node. */
  isSubagentLive?(sessionId: string, name: string): boolean
}

/** Type guard: check if a value is a non-null object */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object'
}

/** Safely extract trimmed text from a text block */
function safeText(block: unknown): string {
  if (!isRecord(block)) return ''
  return String(block.text || '').trim()
}

/** Safely extract trimmed thinking content from a thinking block */
function safeThinking(block: unknown): string {
  if (!isRecord(block)) return ''
  return String(block.thinking || '').trim()
}

/** Returns the signature string if a thinking block is redacted
 *  (plaintext stripped but signature present, as Opus 4.7+ does), else null. */
function redactedThinkingSignature(block: unknown): string | null {
  if (!isRecord(block)) return null
  if (String(block.thinking || '').trim()) return null
  const sig = block.signature
  return typeof sig === 'string' && sig.length > 0 ? sig : null
}

/** Build the dedup hash key for a thinking block. Prefers the transcript entry
 *  UUID; falls back to a prefix of the content (or signature, for redacted blocks). */
function thinkingHashKey(entryUuid: string | undefined, fallbackSource: string): string {
  return entryUuid
    ? `thinking:${entryUuid}`
    : `thinking:${fallbackSource.slice(0, HASH_PREFIX_MAX)}`
}

/** Placeholder shown for redacted thinking blocks (matches Claude Code's UI label). */
const REDACTED_THINKING_LABEL = 'Thinking...'

/** Claude Code writes placeholder model ids such as `<synthetic>` on locally
 *  generated assistant messages (API errors, interrupts). They are not models. */
function isRealModelId(model: unknown): model is string {
  return typeof model === 'string' && model.length > 0 && !model.startsWith('<')
}

/** What the parent transcript records about an Agent/Task launch in the
 *  entry-level `toolUseResult` field of the user entry carrying its tool_result. */
function parseAgentToolUseResult(toolUseResult: unknown): { isAsync: boolean; model?: string; agentId?: string } {
  if (!isRecord(toolUseResult)) return { isAsync: false }
  return {
    isAsync: toolUseResult.status === 'async_launched' || toolUseResult.isAsync === true,
    model: isRealModelId(toolUseResult.resolvedModel) ? toolUseResult.resolvedModel : undefined,
    // Later notifications and TaskOutput calls name the task by this id
    agentId: typeof toolUseResult.agentId === 'string' && toolUseResult.agentId ? toolUseResult.agentId : undefined,
  }
}

/** A background Workflow launch, from the `toolUseResult` of its tool_result.
 *  The run's subagents write under `subagents/workflows/<runId>/`. */
function parseWorkflowLaunch(toolUseResult: unknown): { runId?: string; taskId?: string } | null {
  if (!isRecord(toolUseResult) || toolUseResult.status !== 'async_launched') return null
  return {
    runId: typeof toolUseResult.runId === 'string' && toolUseResult.runId ? toolUseResult.runId : undefined,
    taskId: typeof toolUseResult.taskId === 'string' && toolUseResult.taskId ? toolUseResult.taskId : undefined,
  }
}

const TASK_NOTIFICATION_PREFIX = '<task-notification'

/** Text of a user entry's content, whether a plain string or text blocks. */
function userContentText(content: TranscriptEntry['message']['content']): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.map(safeText).filter(Boolean).join('\n')
}

function xmlTag(text: string, tag: string): string | undefined {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))
  if (!match) return undefined
  return match[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}

/** The `<task-notification>` text a raw transcript entry carries, or ''.
 *  Older Claude Code writes it as a user message; newer versions as a
 *  queue-operation enqueue and a queued_command attachment (often both). */
function taskNotificationText(raw: Record<string, unknown>): string {
  if (raw.type === 'queue-operation' && raw.operation === 'enqueue' && typeof raw.content === 'string') {
    return raw.content.trim()
  }
  if (raw.type === 'attachment' && isRecord(raw.attachment) && raw.attachment.type === 'queued_command'
      && typeof raw.attachment.prompt === 'string') {
    return raw.attachment.prompt.trim()
  }
  if (raw.type === 'user' && isRecord(raw.message)) {
    return userContentText((raw.message as TranscriptEntry['message']).content)
  }
  return ''
}

/** A `<task-notification>`: a background task stopped. */
export interface TaskNotification {
  /** The launching tool_use. Absent from some notices (a finish after an
   *  interim notice, a session-resume orphan notice); a SendMessage resume's
   *  finish carries the SendMessage call's id instead. */
  toolUseId?: string
  /** The task's id: an Agent launch's `agentId`, a Workflow launch's `taskId`.
   *  A batch notice about a previous session lists several. */
  taskIds: string[]
  status: string
  summary: string
  /** The agent stopped but its own background work is still running: it will
   *  resume, and the same task-id notifies again when it really finishes. */
  interim: boolean
}

/** Parse a `<task-notification>` block (sent when a background task stops). */
export function parseTaskNotification(text: string): TaskNotification | null {
  if (!text.startsWith(TASK_NOTIFICATION_PREFIX)) return null
  const toolUseId = xmlTag(text, 'tool-use-id')
  const taskIds = [...text.matchAll(/<task-id>([\s\S]*?)<\/task-id>/g)].map(m => m[1].trim()).filter(Boolean)
  if (!toolUseId && taskIds.length === 0) return null
  const summaryTag = xmlTag(text, 'summary') || ''
  return {
    ...(toolUseId ? { toolUseId } : {}),
    taskIds,
    status: xmlTag(text, 'status') || 'completed',
    summary: xmlTag(text, 'result') || summaryTag,
    interim: /is waiting on its own background work/i.test(summaryTag) || /may be interim/i.test(xmlTag(text, 'note') || ''),
  }
}

/** The agent a SendMessage result says it resumed (it had finished), or undefined.
 *  A message to an agent that is still running resumes nothing. */
function resumedAgentId(toolUseResult: unknown): string | undefined {
  if (!isRecord(toolUseResult)) return undefined
  const id = toolUseResult.resumedAgentId ?? toolUseResult.revivedAgentId
  return typeof id === 'string' && id ? id : undefined
}

/** Identity of a notice. Claude Code writes each one up to three times (queue
 *  entry, attachment, user message), and a copy can land after a SendMessage
 *  resumed the agent; a later real finish differs in its <usage>. */
function taskNotificationKey(text: string, n: TaskNotification): string {
  return JSON.stringify([n.toolUseId ?? '', n.taskIds, n.status, xmlTag(text, 'summary') ?? '', xmlTag(text, 'usage') ?? ''])
}

/** When a raw transcript entry was written (ms), or NaN if it has no timestamp. */
function entryTime(raw: Record<string, unknown>): number {
  return typeof raw.timestamp === 'string' ? Date.parse(raw.timestamp) : NaN
}

/** Whether output written at `outputAt` came after an event at `eventAt`.
 *  Unknown times count as after, as before timestamps were compared. */
export function writtenAfter(outputAt: number, eventAt: number | undefined): boolean {
  return !(eventAt !== undefined && Number.isFinite(eventAt) && Number.isFinite(outputAt) && outputAt <= eventAt)
}

/** Whether a TaskStop call stopped its task ("No task found" stops nothing). */
function taskStopSucceeded(content: unknown, toolUseResult: unknown): boolean {
  const message = isRecord(toolUseResult) && typeof toolUseResult.message === 'string' ? toolUseResult.message
    : typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(b => (isRecord(b) && typeof b.text === 'string' ? b.text : '')).join('\n') : ''
  return message.includes('Successfully stopped task:')
}

/** Statuses a TaskOutput result reports for a task that has stopped. */
const FINAL_TASK_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled'])

/** A TaskOutput tool_result that reports its task stopped: the task's final status, or null. */
function finishedTaskOutputStatus(content: unknown): string | null {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(b => (isRecord(b) && typeof b.text === 'string' ? b.text : '')).join('\n') : ''
  if (xmlTag(text, 'retrieval_status') !== 'success') return null
  const status = xmlTag(text, 'status')
  return status && FINAL_TASK_STATUSES.has(status) ? status : null
}

export class TranscriptParser {
  /** Per-subagent dedup state for inline progress events, keyed by parentToolUseID */
  private inlineSubagentState = new Map<string, {
    agentName: string
    pending: Map<string, PendingToolCall>
    seen: Set<string>
    seenMessages: Set<string>
  }>()
  /** Maps Agent tool_use ID → resolved child agent name (set in handleToolUse) */
  private subagentChildNames = new Map<string, string>()
  /** Background Agent/Task launches waiting for their <task-notification>, keyed by tool_use ID.
   *  Their tool_result only confirms the launch; the real finish arrives later. */
  private backgroundSubagents = new Map<string, {
    childName: string; parent: string; sessionId?: string; taskId?: string
    /** Stopped "waiting on its own background work": its node is closed, but
     *  it may carry on (shown again) and its real finish is still to come. */
    interim?: boolean
    /** When that notice was written (ms): only output after it shows it again. */
    interimAt?: number
  }>()
  /** Background Workflow runs waiting for their <task-notification>, keyed by tool_use ID. */
  private backgroundWorkflows = new Map<string, { parent: string; runId?: string; taskId?: string }>()
  /** TaskOutput calls awaiting their result: tool_use ID → the task ID they read. */
  private taskOutputCalls = new Map<string, string>()
  /** TaskStop calls awaiting their result: tool_use ID → the task ID they stop. */
  private taskStopCalls = new Map<string, string>()
  /** Notices already handled, by session, so their other copies are ignored. */
  private handledNotices = new Map<string, Set<string>>()
  /** Background subagents by agentId, so a SendMessage that resumes one after
   *  it finished can show it again. */
  private knownAgents = new Map<string, { name: string; parent: string; sessionId?: string }>()
  /** Subagents a prescan found still running (launched, not finished), by
   *  session ID, with the task ID that names a background one's transcript. */
  private runningAtAttach = new Map<string, Array<{ name: string; taskId?: string }>>()

  constructor(private delegate: TranscriptParserDelegate) {}

  /** The Agent/Task subagents the last prescan of this session found still
   *  running, one entry per launch. A background launch carries its task ID
   *  (its transcript is `subagents/agent-<taskId>.jsonl`). Returned once. */
  takeRunningSubagents(sessionId: string): Array<{ name: string; taskId?: string }> {
    const running = this.runningAtAttach.get(sessionId) ?? []
    this.runningAtAttach.delete(sessionId)
    return running
  }

  /** Clean up state associated with a completed session to prevent unbounded Map growth.
   *  Pass the session's pending tool_use_ids so we can remove orphaned entries. */
  clearSessionState(pendingToolUseIds: Iterable<string>, sessionId?: string): void {
    for (const toolUseId of pendingToolUseIds) {
      this.inlineSubagentState.delete(toolUseId)
      this.subagentChildNames.delete(toolUseId)
      this.taskOutputCalls.delete(toolUseId)
      this.taskStopCalls.delete(toolUseId)
    }
    if (sessionId) {
      this.runningAtAttach.delete(sessionId)
      this.handledNotices.delete(sessionId)
      for (const [agentId, known] of this.knownAgents) {
        if (known.sessionId === sessionId) this.knownAgents.delete(agentId)
      }
      for (const [toolUseId, bg] of this.backgroundSubagents) {
        if (bg.sessionId !== sessionId) continue
        this.backgroundSubagents.delete(toolUseId)
        this.subagentChildNames.delete(toolUseId)
        this.inlineSubagentState.delete(toolUseId)
      }
    }
  }

  processTranscriptLine(
    line: string,
    agentName = ORCHESTRATOR_NAME,
    ctxPending: Map<string, PendingToolCall>,
    ctxSeen: Set<string>,
    sessionId?: string,
    ctxSeenMessages?: Set<string>,
  ): void {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line.trim()) as Record<string, unknown>
    } catch (err) {
      log.debug('Skipping unparseable line:', err)
      return
    }

    // Handle inline subagent progress events (newer Claude Code versions)
    if (parsed.type === 'progress') {
      this.handleProgressEvent(parsed, sessionId)
      return
    }

    // A background task finished. Only Agent/Task and Workflow launches we're
    // tracking are acted on; background Bash and other tasks send the same
    // block. A user-message copy is still filtered below as system-injected.
    const noticeText = taskNotificationText(parsed)
    const notification = parseTaskNotification(noticeText)
    if (notification && this.firstCopyOfNotice(noticeText, notification, sessionId)) {
      this.handleTaskNotification(notification, sessionId, entryTime(parsed))
    }

    // Only process actual conversation entries (user/assistant turns)
    if (parsed.type !== 'user' && parsed.type !== 'assistant') {
      return
    }

    const msg = parsed.message as TranscriptEntry['message'] | undefined
    if (!msg) { return }

    // Now we know this is a valid transcript entry
    const entry: TranscriptEntry = {
      sessionId: parsed.sessionId as string,
      type: parsed.type as string,
      uuid: parsed.uuid as string | undefined,
      message: msg,
    }

    // Try to set session label from first user message (for live events after session start)
    if (sessionId) {
      this.maybeSetSessionLabel(entry, sessionId)
    }

    const role = msg.role // 'assistant', 'user', 'human'

    const session = sessionId ? this.delegate.getSession(sessionId) : undefined

    // Extract model from assistant messages (updates tokensMax on the frontend).
    // Per-agent tracking: re-emit when the model changes (e.g. /model switch).
    if (session && entry.type === 'assistant' && isRealModelId(msg.model) && session.modelDetectedAgents.get(agentName) !== msg.model) {
      session.modelDetectedAgents.set(agentName, msg.model)
      if (!session.model) session.model = msg.model
      this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'model_detected',
        payload: { agent: agentName, model: msg.model },
      }, sessionId)
    }

    // Dedup set for messages (context compression replays old messages)
    const seenMsgs = ctxSeenMessages ?? session?.seenMessageHashes

    // Handle string content (user messages are often just strings)
    if (typeof msg.content === 'string' && msg.content.trim()) {
      if (role === 'user' || role === 'human') {
        const text = msg.content.trim()
        // Skip system-injected context (continuation summaries, IDE context, etc.)
        if (!this.isSystemInjectedContent(text)) {
          const hash = entry.uuid ? `user:${entry.uuid}` : `user:${text.slice(0, HASH_PREFIX_MAX)}`
          if (seenMsgs && seenMsgs.has(hash)) { /* skip duplicate */ }
          else {
            seenMsgs?.add(hash)
            if (session) { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
            this.delegate.emit({
              time: this.delegate.elapsed(sessionId),
              type: 'message',
              payload: { agent: agentName, role: 'user', content: text.slice(0, MESSAGE_MAX) },
            }, sessionId)
          }
        }
      }
      if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
      return
    }

    if (!Array.isArray(msg.content)) { return }

    // Determine the emitted role from the JSONL entry role
    const emitRole = (role === 'user' || role === 'human') ? 'user' : 'assistant'

    for (const block of msg.content) {
      if (block.type === 'tool_use') {
        const toolBlock = block as ToolUseBlock
        if (ctxSeen.has(toolBlock.id)) { continue }
        ctxSeen.add(toolBlock.id)
        this.handleToolUse(toolBlock, agentName, ctxPending, sessionId)
      } else if (block.type === 'tool_result') {
        this.handleToolResult(block as ToolResultBlock, agentName, ctxPending, sessionId, parsed.toolUseResult, entryTime(parsed))
      } else if (block.type === 'text' && 'text' in block) {
        this.handleTextBlock(block, emitRole, entry.uuid, agentName, seenMsgs, session, sessionId)
      } else if (block.type === 'thinking' && 'thinking' in block) {
        this.handleThinkingBlock(block, entry.uuid, agentName, seenMsgs, session, sessionId)
      }
    }

    if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
  }

  /** Process a text block — dedup, track tokens, emit message event */
  private handleTextBlock(
    block: unknown,
    emitRole: 'user' | 'assistant',
    entryUuid: string | undefined,
    agentName: string,
    seenMsgs: Set<string> | undefined,
    session: WatchedSession | undefined,
    sessionId?: string,
  ): void {
    const text = safeText(block)
    if (!text) return
    // Skip system/IDE context injected into user turns
    if (emitRole === 'user' && this.isSystemInjectedContent(text)) return

    const hash = entryUuid ? `${emitRole}:${entryUuid}` : `${emitRole}:${text.slice(0, HASH_PREFIX_MAX)}`
    if (seenMsgs?.has(hash)) return
    seenMsgs?.add(hash)

    if (session) {
      if (emitRole === 'user') { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
      else { session.contextBreakdown.reasoning += estimateTokensFromText(text) }
    }
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'message',
      payload: { agent: agentName, role: emitRole, content: text.slice(0, MESSAGE_MAX) },
    }, sessionId)
  }

  /** Process a thinking block — dedup, track tokens, emit message event.
   *  Redacted thinking (Opus 4.7+) is shown as a "Thinking..." placeholder. */
  private handleThinkingBlock(
    block: unknown,
    entryUuid: string | undefined,
    agentName: string,
    seenMsgs: Set<string> | undefined,
    session: WatchedSession | undefined,
    sessionId?: string,
  ): void {
    const thinking = safeThinking(block)
    const redactedSig = thinking ? null : redactedThinkingSignature(block)
    if (!thinking && !redactedSig) return

    const hash = thinkingHashKey(entryUuid, thinking || redactedSig || '')
    if (seenMsgs?.has(hash)) return
    seenMsgs?.add(hash)

    // Reasoning tokens are unknown for redacted blocks — skip breakdown update
    if (session && thinking) { session.contextBreakdown.reasoning += estimateTokensFromText(thinking) }
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'message',
      payload: {
        agent: agentName,
        role: 'thinking',
        content: thinking ? thinking.slice(0, MESSAGE_MAX) : REDACTED_THINKING_LABEL,
      },
    }, sessionId)
  }

  handleToolUse(
    block: ToolUseBlock,
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
  ): void {
    const toolName = block.name
    const args = summarizeInput(toolName, block.input)

    const rawPath = block.input.file_path || block.input.path
    const filePath = typeof rawPath === 'string' ? rawPath : undefined
    ctxPending.set(block.id, {
      name: toolName,
      args,
      filePath,
      startTime: Date.now(),
    })

    // Check if this is a subagent call (Task in older Claude Code, Agent in newer versions)
    if (toolName === 'Task' || toolName === 'Agent') {
      const childName = resolveSubagentChildName(block.input)
      this.subagentChildNames.set(block.id, childName)
      // Only emit spawn once per running subagent (the file watcher may have
      // already spawned it). A finished subagent's name may be reused, and
      // two launches running at once under one name each count.
      const session = sessionId ? this.delegate.getSession(sessionId) : undefined
      const live = sessionId && this.delegate.isSubagentLive ? this.delegate.isSubagentLive(sessionId, childName) : undefined
      const concurrent = live === true && this.hasOtherUnfinishedLaunch(childName, block.id, ctxPending, sessionId)
      if (!session?.spawnedSubagents.has(childName) || live === false || concurrent) {
        session?.spawnedSubagents.add(childName)
        emitSubagentSpawn(this.delegate, agentName, childName, args, sessionId)
      }
    }

    // Waiting on a background task's output (its result may report the task
    // finished), or stopping one
    if (typeof block.input.task_id === 'string' && block.input.task_id) {
      if (toolName === 'TaskOutput') this.taskOutputCalls.set(block.id, block.input.task_id)
      if (toolName === 'TaskStop') this.taskStopCalls.set(block.id, block.input.task_id)
    }

    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_call_start',
      payload: {
        agent: agentName,
        tool: toolName,
        toolUseId: block.id,
        args,
        preview: `${toolName}: ${args}`.slice(0, PREVIEW_MAX),
        inputData: extractInputData(toolName, block.input),
      },
    }, sessionId)
  }

  handleToolResult(
    block: ToolResultBlock,
    agentName: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
    toolUseResult?: unknown,
    /** When the entry carrying this result was written (ms), NaN if unknown */
    at = NaN,
  ): void {
    const pending = ctxPending.get(block.tool_use_id)
    // Skip orphaned tool_results (their tool_use was deduped during catch-up)
    if (!pending) { return }
    const toolName = pending.name
    const result = summarizeResult(block.content)
    const tokenCost = estimateTokensFromContent(block.content)

    // Update context breakdown
    if (sessionId) {
      const session = this.delegate.getSession(sessionId)
      if (session) {
        if (toolName === 'Task' || toolName === 'Agent') {
          session.contextBreakdown.subagentResults += tokenCost
        } else {
          session.contextBreakdown.toolResults += tokenCost
        }
      }
    }

    ctxPending.delete(block.tool_use_id)

    // Build discovery for file-related tools
    const discovery = buildDiscovery(toolName, pending?.filePath || '', result)

    if (toolName === 'Task' || toolName === 'Agent') {
      const childName = this.subagentChildNames.get(block.tool_use_id) || pending?.args?.slice(0, CHILD_NAME_MAX) || 'subagent'
      const launch = parseAgentToolUseResult(toolUseResult)
      if (launch.model) { this.emitSubagentModel(childName, launch.model, sessionId) }

      if (launch.isAsync) {
        // Background launch: the subagent keeps running. It finishes when its
        // <task-notification> arrives (see handleTaskNotification).
        this.backgroundSubagents.set(block.tool_use_id, { childName, parent: agentName, sessionId, taskId: launch.agentId })
        if (launch.agentId) this.knownAgents.set(launch.agentId, { name: childName, parent: agentName, sessionId })
      } else {
        // Clean up inline subagent tracking state
        this.subagentChildNames.delete(block.tool_use_id)
        this.inlineSubagentState.delete(block.tool_use_id)
        this.emitSubagentFinished(childName, agentName, result, sessionId)
      }
    }

    // A Workflow run finishing: its subagents live under subagents/workflows/
    // and never produce Task/Agent tool_results, so complete their nodes now.
    // A background launch only confirms the start: the run finishes when its
    // <task-notification> arrives (see handleTaskNotification).
    if (toolName === 'Workflow') {
      const launch = parseWorkflowLaunch(toolUseResult)
      if (launch) {
        this.backgroundWorkflows.set(block.tool_use_id, { parent: agentName, runId: launch.runId, taskId: launch.taskId })
      } else {
        this.completeWorkflowSubagents(agentName, sessionId, undefined, at)
      }
    }

    // SendMessage that resumed a finished background subagent: it runs again
    // until its next finish, which carries its agentId as the task-id
    if (toolName === 'SendMessage') {
      const agentId = resumedAgentId(toolUseResult)
      const known = agentId ? this.knownAgents.get(agentId) : undefined
      if (agentId && known && !this.isBackgroundRunning(agentId, sessionId)) {
        this.dropInterimEntries(agentId, sessionId)
        this.backgroundSubagents.set(block.tool_use_id, { childName: known.name, parent: known.parent, sessionId, taskId: agentId })
        emitSubagentSpawn(this.delegate, known.parent, known.name, known.name, sessionId)
      }
    }

    // TaskStop that stopped a background task
    if (toolName === 'TaskStop') {
      const taskId = this.taskStopCalls.get(block.tool_use_id)
      this.taskStopCalls.delete(block.tool_use_id)
      if (taskId && taskStopSucceeded(block.content, toolUseResult)) {
        this.handleTaskNotification({ taskIds: [taskId], status: 'stopped', summary: '', interim: false }, sessionId, at)
      }
    }

    // TaskOutput that reports its background task stopped
    if (toolName === 'TaskOutput') {
      const taskId = this.taskOutputCalls.get(block.tool_use_id)
      this.taskOutputCalls.delete(block.tool_use_id)
      const status = taskId ? finishedTaskOutputStatus(block.content) : null
      if (taskId && status) {
        this.handleTaskNotification({ taskIds: [taskId], status, summary: '', interim: false }, sessionId, at)
      }
    }

    // Detect errors in tool output
    const isError = detectError(result)
    const errorMessage = isError ? result.slice(0, FAILED_RESULT_MAX) : undefined

    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'tool_call_end',
      payload: {
        agent: agentName,
        tool: toolName,
        toolUseId: block.tool_use_id,
        result: result.slice(0, RESULT_MAX),
        tokenCost,
        ...(discovery ? { discovery } : {}),
        ...(isError ? { isError, errorMessage } : {}),
      },
    }, sessionId)

    // Emit updated context breakdown
    if (sessionId) {
      const session = this.delegate.getSession(sessionId)
      if (session) { this.delegate.emitContextUpdate(agentName, session, sessionId) }
    }
  }

  private emitSubagentFinished(childName: string, parent: string, summary: string, sessionId?: string): void {
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'subagent_return',
      payload: { child: childName, parent, summary: summary.slice(0, ARGS_MAX) },
    }, sessionId)
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'agent_complete',
      payload: { name: childName },
    }, sessionId)
  }

  /** Report a subagent's model from the parent transcript, unless its own
   *  transcript already did. Covers subagents whose file is never tailed. */
  private emitSubagentModel(childName: string, model: string, sessionId?: string): void {
    const session = sessionId ? this.delegate.getSession(sessionId) : undefined
    if (!session || session.modelDetectedAgents.has(childName)) return
    session.modelDetectedAgents.set(childName, model)
    this.delegate.emit({
      time: this.delegate.elapsed(sessionId),
      type: 'model_detected',
      payload: { agent: childName, model },
    }, sessionId)
  }

  private handleTaskNotification(notification: TaskNotification, sessionId?: string, at = NaN): void {
    const taskIds = new Set(notification.taskIds)
    // A launch is named by its tool_use ID or by its task ID (a finish after an
    // interim notice, a resume orphan notice, a SendMessage resume, TaskOutput)
    const matches = (toolUseId: string, taskId?: string) =>
      toolUseId === notification.toolUseId || (taskId !== undefined && taskIds.has(taskId))

    if (!notification.interim) {
      for (const [toolUseId, wf] of [...this.backgroundWorkflows]) {
        if (!matches(toolUseId, wf.taskId)) continue
        this.backgroundWorkflows.delete(toolUseId)
        this.completeWorkflowSubagents(wf.parent, sessionId, wf.runId, at)
      }
    }
    const summary = notification.status === 'completed'
      ? notification.summary
      : `[${notification.status}] ${notification.summary}`.trim()
    for (const [toolUseId, bg] of [...this.backgroundSubagents]) {
      if (!matches(toolUseId, bg.taskId)) continue
      if (bg.sessionId && sessionId && bg.sessionId !== sessionId) continue
      if (notification.interim) {
        // "Waiting on its own background work": often it never carries on, so
        // close its node now. If it does, its transcript shows it again
        // (resumeInterimSubagent) and the same task-id notifies again.
        if (!bg.interim) {
          bg.interim = true
          bg.interimAt = at
          this.emitSubagentFinished(bg.childName, bg.parent, summary, sessionId)
        }
        continue
      }
      this.backgroundSubagents.delete(toolUseId)
      this.subagentChildNames.delete(toolUseId)
      this.inlineSubagentState.delete(toolUseId)
      if (!bg.interim) this.emitSubagentFinished(bg.childName, bg.parent, summary, sessionId)
    }
  }

  /** Whether this is the first copy of a notice seen in the session. */
  private firstCopyOfNotice(text: string, notification: TaskNotification, sessionId?: string): boolean {
    if (!sessionId) return true
    let seen = this.handledNotices.get(sessionId)
    if (!seen) { seen = new Set(); this.handledNotices.set(sessionId, seen) }
    const key = taskNotificationKey(text, notification)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }

  /** Whether a background subagent with this agentId is running (its node open). */
  private isBackgroundRunning(agentId: string, sessionId?: string): boolean {
    return [...this.backgroundSubagents.values()].some(bg =>
      bg.taskId === agentId && !bg.interim && (!bg.sessionId || !sessionId || bg.sessionId === sessionId))
  }

  /** Forget an agent's interim entries: it is being reopened under a new launch. */
  private dropInterimEntries(agentId: string, sessionId?: string): void {
    for (const [toolUseId, bg] of [...this.backgroundSubagents]) {
      if (bg.taskId !== agentId || !bg.interim) continue
      if (bg.sessionId && sessionId && bg.sessionId !== sessionId) continue
      this.backgroundSubagents.delete(toolUseId)
    }
  }

  /** A background subagent closed by an interim notice wrote new output: it
   *  carried on, so show it again until its real finish. Returns whether it did. */
  resumeInterimSubagent(agentId: string, sessionId: string, outputAt = NaN): boolean {
    for (const bg of this.backgroundSubagents.values()) {
      if (bg.taskId !== agentId || !bg.interim) continue
      if (bg.sessionId && bg.sessionId !== sessionId) continue
      // Output from before the notice, read late, is not carrying on
      if (!writtenAfter(outputAt, bg.interimAt)) continue
      bg.interim = false
      emitSubagentSpawn(this.delegate, bg.parent, bg.childName, bg.childName, sessionId)
      return true
    }
    return false
  }

  /** Whether another Agent/Task launch with this child name is still running:
   *  a foreground one awaiting its tool_result, or a background one awaiting
   *  its finish. */
  private hasOtherUnfinishedLaunch(
    childName: string,
    toolUseId: string,
    ctxPending: Map<string, PendingToolCall>,
    sessionId?: string,
  ): boolean {
    for (const [id, pending] of ctxPending) {
      if (id === toolUseId || (pending.name !== 'Agent' && pending.name !== 'Task')) continue
      if (this.subagentChildNames.get(id) === childName) return true
    }
    for (const [id, bg] of this.backgroundSubagents) {
      if (id === toolUseId || bg.childName !== childName) continue
      if (!bg.sessionId || !sessionId || bg.sessionId === sessionId) return true
    }
    return false
  }

  /**
   * Emit subagent_return + agent_complete for file-tailed Workflow subagents
   * once their Workflow tool call returns. Workflow runs don't spawn via the
   * Task/Agent tools, so the tool_result completion path above never fires for
   * them and their nodes would otherwise stay "running" for the whole session.
   *
   * The Workflow tool result does not reliably carry the wf_<id> run id (the
   * "Run ID:" line is conditional, and absent entirely for remote launches),
   * so instead of parsing ids out of result text we complete every
   * workflow-path subagent that is idle. Agents belonging to a still-running
   * concurrent Workflow are mid-tool — they hold unmatched pending tool calls
   * — and are left alone.
   *
   * With a `runId` (a background run whose notification arrived), only that
   * run's subagents are completed, busy or not: the run is over.
   */
  private completeWorkflowSubagents(parentName: string, sessionId?: string, runId?: string, at = NaN): void {
    if (!sessionId) return
    // Pick up nested transcripts written since the last directory scan — the
    // flat fs.watch fallback (Linux/Node 18 hosts) can't see writes below
    // workflows/, so discovery may lag behind the Workflow's completion.
    this.delegate.scanSubagents?.(sessionId)
    const session = this.delegate.getSession(sessionId)
    if (!session) return
    const marker = runId
      ? `${path.sep}workflows${path.sep}${runId}${path.sep}`
      : `${path.sep}workflows${path.sep}`
    for (const [filePath, state] of session.subagentWatchers) {
      if (!filePath.includes(marker)) continue
      if (!state.spawnEmitted || state.completed) continue
      if (!runId && state.pendingToolCalls.size > 0) continue
      state.completed = true
      state.completedAt = Number.isFinite(at) ? at : undefined
      this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'subagent_return',
        payload: { child: state.agentName, parent: parentName, summary: 'workflow run finished' },
      }, sessionId)
      this.delegate.emit({
        time: this.delegate.elapsed(sessionId),
        type: 'agent_complete',
        payload: { name: state.agentName },
      }, sessionId)
    }
  }

  /**
   * Handle inline progress events from newer Claude Code versions.
   * These carry subagent transcript entries directly in the main JSONL,
   * keyed by parentToolUseID (the Agent tool_use that spawned the subagent).
   */
  private handleProgressEvent(
    parsed: Record<string, unknown>,
    sessionId?: string,
  ): void {
    const data = parsed.data
    if (!isRecord(data) || data.type !== 'agent_progress') { return }

    const innerEntry = data.message as TranscriptEntry | undefined
    if (!innerEntry?.message) { return }

    const parentToolUseID = typeof parsed.parentToolUseID === 'string' ? parsed.parentToolUseID : undefined
    if (!parentToolUseID) { return }

    // Get or create per-subagent dedup state
    let subState = this.inlineSubagentState.get(parentToolUseID)
    if (!subState) {
      // Resolve agent name from the stored child name (set when the Agent tool_use was parsed)
      const childName = this.subagentChildNames.get(parentToolUseID) || generateSubagentFallbackName('', this.inlineSubagentState.size + 1)
      subState = {
        agentName: childName,
        pending: new Map(),
        seen: new Set(),
        seenMessages: new Set(),
      }
      this.inlineSubagentState.set(parentToolUseID, subState)

      // Mark this subagent as receiving inline progress — file watcher should skip events
      if (sessionId) {
        const session = this.delegate.getSession(sessionId)
        session?.inlineProgressAgents.add(childName)
      }
    }

    // Re-wrap as a JSONL line and process through the normal pipeline
    const innerLine = JSON.stringify(innerEntry)
    this.processTranscriptLine(innerLine, subState.agentName, subState.pending, subState.seen, sessionId, subState.seenMessages)
  }

  /**
   * Pre-scan existing file content:
   * 1. Build seenToolUseIds dedup set (prevents re-emitting old tool calls)
   * 2. Return all entries for catch-up emission
   */
  prescanExistingContent(filePath: string, size: number, session: WatchedSession): TranscriptEntry[] {
    if (size === 0) { return [] }
    const catchUpEntries: TranscriptEntry[] = []
    try {
      // Read only up to `size` bytes — the file may have grown since stat.
      // Reading beyond would add tool_use IDs to the dedup set that haven't
      // been accounted for in fileSize, causing readNewLines to silently skip them.
      const content = readFileChunk(filePath, 0, size)
      // Agent/Task launches not finished yet (tool_use ID → child name): no
      // tool_result, or a background launch with no <task-notification>.
      const unfinishedLaunches = new Map<string, string>()
      const launchedNames = new Set<string>()
      const launchTaskIds = new Map<string, string>() // Agent tool_use ID → its agentId
      const taskOutputCalls = new Map<string, string>() // TaskOutput tool_use ID → task ID
      const taskStopCalls = new Map<string, string>() // TaskStop tool_use ID → task ID
      // A background task stopped: drop it from what is still running at attach.
      // After an interim notice it is not running either, but stays known so
      // new output shows it again and its real finish closes it quietly.
      const finish = (n: TaskNotification, at = NaN) => {
        const taskIds = new Set(n.taskIds)
        const hit = (toolUseId: string, taskId?: string) => toolUseId === n.toolUseId || (taskId !== undefined && taskIds.has(taskId))
        for (const [id, bg] of [...this.backgroundSubagents]) {
          if (!hit(id, bg.taskId)) continue
          if (n.interim) { bg.interim = true; bg.interimAt = at }
          else this.backgroundSubagents.delete(id)
        }
        if (!n.interim) {
          for (const [id, wf] of [...this.backgroundWorkflows]) { if (hit(id, wf.taskId)) this.backgroundWorkflows.delete(id) }
        }
        for (const [id] of [...unfinishedLaunches]) { if (hit(id, launchTaskIds.get(id))) unfinishedLaunches.delete(id) }
      }
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) { continue }
        try {
          const raw = JSON.parse(line.trim()) as Record<string, unknown>
          // Track background subagents still running at attach time, so the
          // <task-notification> that arrives later can complete them.
          const noticeText = taskNotificationText(raw)
          const notification = parseTaskNotification(noticeText)
          if (notification && this.firstCopyOfNotice(noticeText, notification, session.sessionId)) finish(notification, entryTime(raw))
          const entry = raw as unknown as TranscriptEntry & { toolUseResult?: unknown }
          // Only user/assistant turns count: other entries, such as
          // `api-request-blob`, repeat earlier tool_use blocks and messages.
          if (entry.type !== 'user' && entry.type !== 'assistant') { continue }
          // Build dedup sets for tool_use blocks and messages + accumulate token counts
          const isUser = entry.message?.role === 'user' || entry.message?.role === 'human'
          if (entry.message && Array.isArray(entry.message.content)) {
            for (const block of entry.message.content) {
              if (block.type === 'tool_use' && (block as ToolUseBlock).id) {
                const toolBlock = block as ToolUseBlock
                session.seenToolUseIds.add(toolBlock.id)
                // Track subagent names so handleToolResult can resolve the child
                // name on completion, and which launches are still running.
                if (toolBlock.name === 'Agent' || toolBlock.name === 'Task') {
                  const childName = resolveSubagentChildName(toolBlock.input)
                  this.subagentChildNames.set(toolBlock.id, childName)
                  unfinishedLaunches.set(toolBlock.id, childName)
                  launchedNames.add(childName)
                }
                if (typeof toolBlock.input.task_id === 'string' && toolBlock.input.task_id) {
                  if (toolBlock.name === 'TaskOutput') taskOutputCalls.set(toolBlock.id, toolBlock.input.task_id)
                  if (toolBlock.name === 'TaskStop') taskStopCalls.set(toolBlock.id, toolBlock.input.task_id)
                }
                // Track pending tool calls so handleToolResult works after reconnect
                const args = summarizeInput(toolBlock.name, toolBlock.input)
                const rawPath = toolBlock.input.file_path || toolBlock.input.path
                const filePath = typeof rawPath === 'string' ? rawPath : undefined
                session.pendingToolCalls.set(toolBlock.id, { name: toolBlock.name, args, filePath, startTime: Date.now() })
              } else if (block.type === 'tool_result') {
                const resultBlock = block as ToolResultBlock
                const childName = resultBlock.tool_use_id ? this.subagentChildNames.get(resultBlock.tool_use_id) : undefined
                const agentLaunch = parseAgentToolUseResult(entry.toolUseResult)
                if (childName && agentLaunch.isAsync) {
                  this.backgroundSubagents.set(resultBlock.tool_use_id, { childName, parent: ORCHESTRATOR_NAME, sessionId: session.sessionId, taskId: agentLaunch.agentId })
                  if (agentLaunch.agentId) {
                    launchTaskIds.set(resultBlock.tool_use_id, agentLaunch.agentId)
                    this.knownAgents.set(agentLaunch.agentId, { name: childName, parent: ORCHESTRATOR_NAME, sessionId: session.sessionId })
                  }
                } else if (childName) {
                  unfinishedLaunches.delete(resultBlock.tool_use_id)
                }
                if (resultBlock.tool_use_id && session.pendingToolCalls.get(resultBlock.tool_use_id)?.name === 'Workflow') {
                  const launch = parseWorkflowLaunch(entry.toolUseResult)
                  if (launch) { this.backgroundWorkflows.set(resultBlock.tool_use_id, { parent: ORCHESTRATOR_NAME, runId: launch.runId, taskId: launch.taskId }) }
                }
                // A SendMessage that resumed a finished subagent reopens it
                if (resultBlock.tool_use_id && session.pendingToolCalls.get(resultBlock.tool_use_id)?.name === 'SendMessage') {
                  const agentId = resumedAgentId(entry.toolUseResult)
                  const known = agentId ? this.knownAgents.get(agentId) : undefined
                  const stillRunning = [...unfinishedLaunches.keys()].some(id => launchTaskIds.get(id) === agentId)
                  if (agentId && known && !stillRunning) {
                    this.dropInterimEntries(agentId, session.sessionId)
                    unfinishedLaunches.set(resultBlock.tool_use_id, known.name)
                    launchTaskIds.set(resultBlock.tool_use_id, agentId)
                    this.backgroundSubagents.set(resultBlock.tool_use_id, { childName: known.name, parent: known.parent, sessionId: session.sessionId, taskId: agentId })
                  }
                }
                const stoppedTask = resultBlock.tool_use_id ? taskStopCalls.get(resultBlock.tool_use_id) : undefined
                if (stoppedTask) {
                  taskStopCalls.delete(resultBlock.tool_use_id)
                  if (taskStopSucceeded(resultBlock.content, entry.toolUseResult)) finish({ taskIds: [stoppedTask], status: 'stopped', summary: '', interim: false })
                }
                const readTask = resultBlock.tool_use_id ? taskOutputCalls.get(resultBlock.tool_use_id) : undefined
                if (readTask) {
                  taskOutputCalls.delete(resultBlock.tool_use_id)
                  const status = finishedTaskOutputStatus(resultBlock.content)
                  if (status) finish({ taskIds: [readTask], status, summary: '', interim: false })
                }
                // Clear matched pending tool call
                if (resultBlock.tool_use_id) {
                  session.pendingToolCalls.delete(resultBlock.tool_use_id)
                }
                // Accumulate tool result tokens
                session.contextBreakdown.toolResults += estimateTokensFromContent(resultBlock.content)
              } else if (block.type === 'text' && 'text' in block) {
                const text = safeText(block)
                if (text) {
                  const emitRole = isUser ? 'user' : 'assistant'
                  const hashKey = entry.uuid ? `${emitRole}:${entry.uuid}` : `${emitRole}:${text.slice(0, HASH_PREFIX_MAX)}`
                  session.seenMessageHashes.add(hashKey)
                  // Accumulate text tokens
                  if (isUser) { session.contextBreakdown.userMessages += estimateTokensFromText(text) }
                  else { session.contextBreakdown.reasoning += estimateTokensFromText(text) }
                }
              } else if (block.type === 'thinking' && 'thinking' in block) {
                const thinking = safeThinking(block)
                const redactedSig = thinking ? null : redactedThinkingSignature(block)
                if (thinking || redactedSig) {
                  session.seenMessageHashes.add(thinkingHashKey(entry.uuid, thinking || redactedSig || ''))
                  if (thinking) { session.contextBreakdown.reasoning += estimateTokensFromText(thinking) }
                }
              }
            }
          } else if (entry.type === 'user' && typeof entry.message?.content === 'string') {
            const text = entry.message.content.trim()
            if (text) {
              const hashKey = entry.uuid ? `user:${entry.uuid}` : `user:${text.slice(0, HASH_PREFIX_MAX)}`
              session.seenMessageHashes.add(hashKey)
              session.contextBreakdown.userMessages += estimateTokensFromText(text)
            }
          }
          // Extract model from first assistant message
          if (entry.type === 'assistant' && isRealModelId(entry.message?.model) && !session.model) {
            session.model = entry.message.model
          }
          // Collect emittable entries (user and assistant turns)
          if (entry.type === 'user' || entry.type === 'assistant') {
            catchUpEntries.push(entry)
          }
        } catch (err) { log.debug('Skipping unparseable transcript line:', err) }
      }
      // Running subagents get a node at attach (see takeRunningSubagents).
      // Finished ones are marked spawned so a later write to their transcript
      // (e.g. a SendMessage resume, whose finish carries another tool_use ID)
      // can't bring them back as a node that never completes.
      // One entry per running launch: two running under one name are two.
      const running = [...unfinishedLaunches].map(([id, name]) => ({ name, taskId: launchTaskIds.get(id) }))
      for (const name of launchedNames) {
        if (!running.some(r => r.name === name)) session.spawnedSubagents.add(name)
      }
      this.runningAtAttach.set(session.sessionId, running)
      log.info(`Pre-scanned ${session.seenToolUseIds.size} existing tool_use IDs, ${catchUpEntries.length} entries total`)

      return catchUpEntries
    } catch (err) {
      log.error('Pre-scan failed:', err)
      return []
    }
  }

  /** Emit message events for pre-existing transcript entries (catch-up on session detection).
   *  Only emits the last user message (the current turn), not the full history. */
  emitCatchUpEntries(entries: TranscriptEntry[], session: WatchedSession, sessionId: string): void {
    // Find the last user entry — that's the current turn
    let lastUserIndex = -1
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].type === 'user') { lastUserIndex = i; break }
    }
    if (lastUserIndex === -1) { return }
    const recentEntries = entries.slice(lastUserIndex)

    for (const entry of recentEntries) {
      const role = entry.type === 'user' ? 'user' : 'assistant'
      const msg = entry.message
      if (!msg) { continue }

      // String content (common for user messages)
      if (typeof msg.content === 'string' && msg.content.trim()) {
        const text = msg.content.trim()
        if (this.isSystemInjectedContent(text)) { continue }
        this.delegate.emit({
          time: 0,
          type: 'message',
          payload: { agent: ORCHESTRATOR_NAME, role, content: text.slice(0, MESSAGE_MAX) },
        }, sessionId)
        continue
      }

      // Array content (text blocks, thinking blocks, tool_use blocks)
      if (!Array.isArray(msg.content)) { continue }
      for (const block of msg.content) {
        if (block.type === 'text' && 'text' in block) {
          const text = safeText(block)
          if (text && !this.isSystemInjectedContent(text)) {
            this.delegate.emit({
              time: 0,
              type: 'message',
              payload: { agent: ORCHESTRATOR_NAME, role, content: text.slice(0, MESSAGE_MAX) },
            }, sessionId)
          }
        }
      }
    }
  }

  /** Extract a human-readable label from the first user message in transcript entries */
  extractSessionLabel(entries: TranscriptEntry[], session: WatchedSession): void {
    if (session.labelSet) return
    for (const entry of entries) {
      if (entry.type !== 'user') continue
      const text = this.extractUserMessageText(entry)
      if (text) {
        session.label = this.truncateLabel(text)
        session.labelSet = true
        return
      }
    }
  }

  /** Extract text content from a user transcript entry, skipping system-injected tags */
  extractUserMessageText(entry: TranscriptEntry): string | null {
    const msg = entry.message
    if (!msg) return null
    if (typeof msg.content === 'string' && msg.content.trim()) {
      const text = msg.content.trim()
      if (!this.isSystemInjectedContent(text)) return text
      return null
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && 'text' in block) {
          const text = safeText(block)
          if (text && !this.isSystemInjectedContent(text)) return text
        }
      }
    }
    return null
  }

  /** Check if text is system-injected context (not a real user/assistant message) */
  isSystemInjectedContent(text: string): boolean {
    return SYSTEM_CONTENT_PREFIXES.some(prefix => text.startsWith(prefix))
  }

  /** Truncate to first line, max chars — fits in a tab */
  truncateLabel(text: string): string {
    const firstLine = text.split('\n')[0].trim()
    if (firstLine.length <= SESSION_LABEL_MAX) return firstLine
    return firstLine.slice(0, SESSION_LABEL_TRUNCATED) + '..'
  }

  /** Update session label on first user message and notify the webview */
  maybeSetSessionLabel(entry: TranscriptEntry, sessionId: string): void {
    const session = this.delegate.getSession(sessionId)
    if (!session || session.labelSet) return
    if (entry.type !== 'user') return
    const text = this.extractUserMessageText(entry)
    if (!text) return
    session.label = this.truncateLabel(text)
    session.labelSet = true
    this.delegate.fireSessionLifecycle({ type: 'updated', sessionId, label: session.label })
  }
}
