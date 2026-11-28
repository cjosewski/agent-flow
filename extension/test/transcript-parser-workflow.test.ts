/**
 * Unit tests for Workflow subagent completion.
 *
 * Workflow-spawned subagents are file-tailed (their transcripts live under
 * subagents/workflows/wf_<id>/) but never spawn via the Task/Agent tools, so
 * the tool_result-driven agent_complete path never fires for them. Instead,
 * when the parent's Workflow tool_result arrives, the parser completes every
 * workflow-path subagent that is idle (no unmatched pending tool calls) —
 * agents of a still-running concurrent Workflow are mid-tool and left alone.
 */

import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { TranscriptParser } from '../src/transcript-parser'
import { AgentEvent, SubagentState, WatchedSession } from '../src/protocol'

const SESSION_ID = 'sess-1'

function makeSubagentState(agentName: string, overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    watcher: null,
    fileSize: 0,
    fileTail: '',
    agentName,
    pendingToolCalls: new Map(),
    seenToolUseIds: new Set(),
    permissionTimer: null,
    permissionEmitted: false,
    spawnEmitted: true,
    completed: false,
    ...overrides,
  }
}

function makeSession(): WatchedSession {
  return {
    sessionId: SESSION_ID,
    filePath: path.join(path.sep, 'proj', `${SESSION_ID}.jsonl`),
    fileWatcher: null,
    pollTimer: null,
    fileSize: 0,
    fileTail: '',
    sessionStartTime: Date.now(),
    pendingToolCalls: new Map(),
    seenToolUseIds: new Set(),
    seenMessageHashes: new Set(),
    sessionDetected: true,
    sessionCompleted: false,
    lastActivityTime: Date.now(),
    inactivityTimer: null,
    subagentWatchers: new Map(),
    spawnedSubagents: new Set(),
    inlineProgressAgents: new Set(),
    subagentsDirWatcher: null,
    subagentsDir: path.join(path.sep, 'proj', SESSION_ID, 'subagents'),
    label: 'test session',
    labelSet: false,
    model: null,
    modelDetectedAgents: new Map(),
    permissionTimer: null,
    permissionEmitted: false,
    contextBreakdown: { systemPrompt: 0, userMessages: 0, toolResults: 0, reasoning: 0, subagentResults: 0 },
  }
}

function subagentPath(session: WatchedSession, ...parts: string[]): string {
  return path.join(session.subagentsDir!, ...parts)
}

function toolUseLine(id: string, name: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
  })
}

function toolResultLine(toolUseId: string, content: string): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
  })
}

describe('Workflow subagent completion', () => {
  let session: WatchedSession
  let events: AgentEvent[]
  let scanCalls: number
  let parser: TranscriptParser

  const process = (line: string) =>
    parser.processTranscriptLine(line, 'Orchestrator', session.pendingToolCalls, session.seenToolUseIds, SESSION_ID, session.seenMessageHashes)

  const completionsFor = (name: string) =>
    events.filter(e => e.type === 'agent_complete' && (e.payload as { name: string }).name === name)

  beforeEach(() => {
    session = makeSession()
    events = []
    scanCalls = 0
    parser = new TranscriptParser({
      emit: (event) => events.push(event),
      elapsed: () => 0,
      getSession: () => session,
      fireSessionLifecycle: () => {},
      emitContextUpdate: () => {},
      scanSubagents: () => { scanCalls++ },
    })
  })

  it('completes idle workflow subagents when the Workflow tool_result arrives', () => {
    const idle = makeSubagentState('workflow-subagent-aaa111')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_ab-c', 'agent-aaa111.jsonl'), idle)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(toolResultLine('toolu_wf1', 'Workflow launched in background. Task ID: 1'))

    assert.equal(completionsFor('workflow-subagent-aaa111').length, 1)
    const ret = events.find(e => e.type === 'subagent_return' && (e.payload as { child: string }).child === 'workflow-subagent-aaa111')
    assert.ok(ret, 'emits subagent_return alongside agent_complete')
    assert.equal((ret!.payload as { parent: string }).parent, 'Orchestrator')
    assert.equal(idle.completed, true)
    assert.equal(scanCalls, 1, 're-scans the subagents dir before completing (flat-watch fallback may lag)')
  })

  it('leaves busy agents (concurrent Workflow) and flat Task/Agent subagents alone', () => {
    const busy = makeSubagentState('workflow-subagent-bbb222', {
      pendingToolCalls: new Map([['toolu_x', { name: 'Bash', args: '', startTime: Date.now() }]]),
    })
    const flat = makeSubagentState('Explore codebase')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_zz-z', 'agent-bbb222.jsonl'), busy)
    session.subagentWatchers.set(subagentPath(session, 'agent-flat1.jsonl'), flat)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(toolResultLine('toolu_wf1', 'done'))

    assert.equal(completionsFor('workflow-subagent-bbb222').length, 0)
    assert.equal(completionsFor('Explore codebase').length, 0)
    assert.equal(busy.completed, false)
    assert.equal(flat.completed, false)
  })

  it('does not re-complete already-completed nodes on a second Workflow result', () => {
    const idle = makeSubagentState('workflow-subagent-aaa111')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_ab-c', 'agent-aaa111.jsonl'), idle)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(toolResultLine('toolu_wf1', 'first run done'))
    process(toolUseLine('toolu_wf2', 'Workflow'))
    process(toolResultLine('toolu_wf2', 'second run done'))

    assert.equal(completionsFor('workflow-subagent-aaa111').length, 1)
  })

  it('skips nodes that were never spawned (no visible node to complete)', () => {
    const unspawned = makeSubagentState('workflow-subagent-ccc333', { spawnEmitted: false })
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_ab-c', 'agent-ccc333.jsonl'), unspawned)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(toolResultLine('toolu_wf1', 'done'))

    assert.equal(completionsFor('workflow-subagent-ccc333').length, 0)
  })
})

/**
 * Background Workflow runs: the Workflow tool_result only confirms the launch
 * (toolUseResult.status === 'async_launched', with the run's wf_<id> runId).
 * The run really finishes when a <task-notification> for that tool_use_id
 * arrives, so that is when its subagents complete.
 */
describe('background Workflow subagent completion', () => {
  let session: WatchedSession
  let events: AgentEvent[]
  let parser: TranscriptParser

  const process = (line: string) =>
    parser.processTranscriptLine(line, 'Orchestrator', session.pendingToolCalls, session.seenToolUseIds, SESSION_ID, session.seenMessageHashes)

  const completionsFor = (name: string) =>
    events.filter(e => e.type === 'agent_complete' && (e.payload as { name: string }).name === name)

  const asyncLaunchLine = (toolUseId: string, runId: string) => JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Workflow launched in background.' }] },
    toolUseResult: { status: 'async_launched', taskType: 'local_workflow', runId },
  })

  const notificationLine = (toolUseId: string, status = 'completed') => JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [
      '<task-notification>',
      '<task-id>wk1</task-id>',
      `<tool-use-id>${toolUseId}</tool-use-id>`,
      `<status>${status}</status>`,
      '<summary>Dynamic workflow "review" completed</summary>',
      '</task-notification>',
    ].join('\n') },
  })

  beforeEach(() => {
    session = makeSession()
    events = []
    parser = new TranscriptParser({
      emit: (event) => events.push(event),
      elapsed: () => 0,
      getSession: () => session,
      fireSessionLifecycle: () => {},
      emitContextUpdate: () => {},
      scanSubagents: () => {},
    })
  })

  it('does not complete subagents at launch', () => {
    const idle = makeSubagentState('review:a')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_run-1', 'agent-a.jsonl'), idle)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(asyncLaunchLine('toolu_wf1', 'wf_run-1'))

    assert.equal(completionsFor('review:a').length, 0)
    assert.equal(idle.completed, false)
  })

  it("completes the run's subagents when its task-notification arrives", () => {
    const idle = makeSubagentState('review:a')
    // A run that finished leaves no live tool calls behind, but a stray
    // unmatched one must not keep the node on screen forever.
    const stray = makeSubagentState('review:b', {
      pendingToolCalls: new Map([['toolu_x', { name: 'Bash', args: '', startTime: Date.now() }]]),
    })
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_run-1', 'agent-a.jsonl'), idle)
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_run-1', 'agent-b.jsonl'), stray)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(asyncLaunchLine('toolu_wf1', 'wf_run-1'))
    process(notificationLine('toolu_wf1'))

    assert.equal(completionsFor('review:a').length, 1)
    assert.equal(completionsFor('review:b').length, 1)
    const ret = events.find(e => e.type === 'subagent_return' && (e.payload as { child: string }).child === 'review:a')
    assert.equal((ret!.payload as { parent: string }).parent, 'Orchestrator')
  })

  it("leaves a concurrent run's subagents alone, then completes them on their own notification", () => {
    const first = makeSubagentState('impl:1')
    const second = makeSubagentState('impl:2')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_run-1', 'agent-1.jsonl'), first)
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_run-2', 'agent-2.jsonl'), second)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(asyncLaunchLine('toolu_wf1', 'wf_run-1'))
    process(toolUseLine('toolu_wf2', 'Workflow'))
    process(asyncLaunchLine('toolu_wf2', 'wf_run-2'))

    process(notificationLine('toolu_wf1'))
    assert.equal(completionsFor('impl:1').length, 1)
    assert.equal(completionsFor('impl:2').length, 0)

    process(notificationLine('toolu_wf2'))
    assert.equal(completionsFor('impl:2').length, 1)
    assert.equal(completionsFor('impl:1').length, 1, 'does not complete a node twice')
  })

  it('ignores notifications for other tasks and repeats', () => {
    const idle = makeSubagentState('review:a')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_run-1', 'agent-a.jsonl'), idle)

    process(toolUseLine('toolu_wf1', 'Workflow'))
    process(asyncLaunchLine('toolu_wf1', 'wf_run-1'))
    process(notificationLine('toolu_bash'))
    assert.equal(completionsFor('review:a').length, 0)

    process(notificationLine('toolu_wf1'))
    process(notificationLine('toolu_wf1'))
    assert.equal(completionsFor('review:a').length, 1)
  })

  it('completes runs launched before attach once their notification arrives', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-wf-'))
    const file = path.join(dir, 'session.jsonl')
    const history = [
      toolUseLine('toolu_old', 'Workflow'),
      asyncLaunchLine('toolu_old', 'wf_old'),
      notificationLine('toolu_old'),
      toolUseLine('toolu_live', 'Workflow'),
      asyncLaunchLine('toolu_live', 'wf_live'),
    ].join('\n') + '\n'
    fs.writeFileSync(file, history)
    parser.prescanExistingContent(file, Buffer.byteLength(history), session)

    const live = makeSubagentState('impl:live')
    session.subagentWatchers.set(subagentPath(session, 'workflows', 'wf_live', 'agent-live.jsonl'), live)

    process(notificationLine('toolu_old'))
    assert.equal(completionsFor('impl:live').length, 0)

    process(notificationLine('toolu_live'))
    assert.equal(completionsFor('impl:live').length, 1)
  })
})
