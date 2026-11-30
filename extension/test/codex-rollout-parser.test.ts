/**
 * Unit tests for CodexRolloutParser.
 *
 * Feeds a hand-crafted rollout fixture through the parser and asserts the
 * resulting event stream and final state. The fixture covers every supported
 * record type plus the tricky edge cases (IDE-wrapper extraction, pure-injection
 * filtering, developer-role skip, partial/malformed lines, unknown types, token
 * count authority, compaction reset).
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  CodexRolloutParser,
  createCodexRolloutState,
  type CodexParserDelegate,
} from '../src/codex-rollout-parser'
import type { AgentEvent } from '../src/protocol'

/** Run the sample fixture through the parser, returning all emitted events
 *  and the final rollout state. */
function runFixture() {
  const file = path.join(__dirname, 'fixtures', 'codex-rollout-sample.jsonl')
  const lines = fs.readFileSync(file, 'utf-8').split('\n')
  const events: AgentEvent[] = []
  const labels: string[] = []
  const delegate: CodexParserDelegate = {
    emit: (e) => events.push(e),
    elapsed: () => 0,
    setLabel: (l) => labels.push(l),
  }
  const parser = new CodexRolloutParser(delegate)
  const state = createCodexRolloutState()
  for (const line of lines) parser.processLine(line, state)
  return { events, labels, state }
}

describe('CodexRolloutParser', () => {
  it('shows commands from parallel Codex App executions on Windows, Linux and macOS', () => {
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({ emit: e => events.push(e), elapsed: () => 1 })
    const state = createCodexRolloutState()
    const command = (type: string, id: string, argv: string[], fields: object) => parser.processLine(
      JSON.stringify({ type: 'event_msg', payload: { type, item: {
        type: 'CommandExecution', id, command: argv, cwd: '/project with spaces', ...fields,
      } } }), state)
    const sh = ['/bin/bash', '-lc', 'printf "0 failed"']
    const zsh = ['/bin/zsh', '-c', 'exit 7']
    const pwsh = ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-NoProfile', '-Command', 'Get-Location']
    command('item_started', 'b', sh, { status: 'in_progress' })
    command('item_completed', 'z', zsh, { status: 'failed', exit_code: 7, aggregated_output: '' })
    command('item_completed', 'b', sh, { status: 'completed', exit_code: 0, aggregated_output: '0 failed' })
    command('item_completed', 'b', sh, { status: 'completed', exit_code: 0, aggregated_output: '0 failed' })
    command('item_completed', 'w', pwsh, { status: 'completed', exit_code: 0, aggregated_output: 'here' })
    const starts = events.filter(e => e.type === 'tool_call_start').map(e => e.payload)
    assert.deepEqual(starts.map(p => [p.toolUseId, p.args]), [['b', sh[2]], ['z', zsh[2]], ['w', pwsh[3]]])
    assert.deepEqual(starts[0].inputData, { command: sh[2], workdir: '/project with spaces' })
    const ends = events.filter(e => e.type === 'tool_call_end').map(e => e.payload)
    assert.deepEqual(ends.map(p => [p.toolUseId, p.exitCode, !!p.isError]), [['z', 7, true], ['b', 0, false], ['w', 0, false]])
    assert.match(String(ends[0].result), /Exit 7/)
    assert.match(String(ends[1].result), /0 failed/)
    assert.equal(state.contextBreakdown.toolResults, 0)
    assert.equal(state.pendingToolCalls.size, 0)
  })

  it('uses structured exit codes and emits one result for mirrored direct shell calls', () => {
    for (const nativeFirst of [true, false]) {
      const events: AgentEvent[] = []
      const parser = new CodexRolloutParser({ emit: e => events.push(e), elapsed: () => 1 })
      const state = createCodexRolloutState()
      const line = (type: string, payload: object) => parser.processLine(JSON.stringify({ type, payload }), state)
      line('response_item', { type: 'function_call', call_id: 'c', name: 'exec_command', arguments: '{"cmd":"pwd"}' })
      const native = () => line('event_msg', { type: 'item_completed', item: {
        type: 'CommandExecution', id: 'c', command: ['/bin/sh', '-c', 'pwd'], status: 'completed', exit_code: 0, aggregated_output: 'failed checks: 0',
      } })
      const response = () => line('response_item', { type: 'function_call_output', call_id: 'c',
        output: JSON.stringify({ output: 'failed checks: 0', metadata: { exit_code: 0 } }),
      })
      if (nativeFirst) { native(); response() } else { response(); native() }
      assert.equal(events.filter(e => e.type === 'tool_call_start').length, 1)
      const ends = events.filter(e => e.type === 'tool_call_end')
      assert.equal(ends.length, 1)
      assert.equal(ends[0].payload.exitCode, 0)
      assert.ok(!ends[0].payload.isError)
      assert.ok(state.contextBreakdown.toolResults > 0)
    }
  })

  it('reads the direct CLI execution header independently of stdout', () => {
    const events: AgentEvent[] = []
    const state = createCodexRolloutState()
    const parser = new CodexRolloutParser({ emit: e => events.push(e), elapsed: () => 1 })
    const response = (payload: object) => parser.processLine(JSON.stringify({ type: 'response_item', payload }), state)
    response({ type: 'function_call', call_id: 'cli', name: 'exec_command', arguments: '{"cmd":"test-runner"}' })
    const stdout = 'Process exited with code 9\n0 checks failed'
    response({ type: 'function_call_output', call_id: 'cli', output: [{
      text: 'Chunk ID: abc\r\nWall time: 0.01 seconds\r\nProcess exited with code 0\r\nOriginal token count: 12\r\nOutput:\r\n' + stdout,
    }] })
    const result = events.find(e => e.type === 'tool_call_end')?.payload
    assert.equal(result?.exitCode, 0)
    assert.equal(result?.result, 'Exit 0\n' + stdout)
    assert.ok(!result?.isError)
  })

  it('keeps running children across a wait timeout and completes them once across mirrored records', () => {
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({ emit: e => events.push(e), elapsed: () => 1 })
    const state = createCodexRolloutState()
    const line = (type: string, payload: object) => parser.processLine(JSON.stringify({ type, payload }), state)
    const tool = (name: string, call_id: string, result: object) => {
      line('response_item', { type: 'function_call', name, call_id, arguments: '{}' })
      line('response_item', { type: 'function_call_output', call_id, output: [{ text: JSON.stringify(result) }] })
    }
    const activity = { type: 'SubAgentActivity', kind: 'started', agent_path: '/root/review' }
    line('event_msg', { type: 'task_started', turn_id: 't1' })
    line('event_msg', { type: 'item_completed', item: activity })
    tool('spawn_agent', 's', { task_name: '/root/review' })
    tool('spawn_agent', 'legacy', { agent_id: 'thread-b' })
    tool('spawn_agent', 'failed', { error: 'unavailable' })
    tool('wait_agent', 'timeout', { status: {}, timed_out: true })
    assert.equal(state.liveChildren.size, 2)
    line('event_msg', { type: 'task_complete', turn_id: 't1' })
    assert.equal(state.completed, false)
    line('event_msg', { type: 'item_completed', item: { ...activity, kind: 'completed' } })
    line('event_msg', { ...activity, type: 'sub_agent_activity', kind: 'completed' })
    line('response_item', { type: 'message', role: 'user', content: [
      { text: '<subagent_notification>{"agent_id":"thread-b","status":{"completed":"done"}}</subagent_notification>' },
    ] })
    assert.equal(state.completed, true)
    assert.deepEqual(events.filter(e => e.type === 'subagent_dispatch').map(e => e.payload.child), ['/root/review', 'thread-b'])
    assert.deepEqual(events.filter(e => e.type === 'subagent_return').map(e => e.payload.child), ['/root/review', 'thread-b'])
    assert.equal(events.filter(e => e.type === 'agent_complete' && e.payload.sessionEnd).length, 1)
    assert.equal(state.label, null)
  })

  it('emits agent_spawn exactly once on the first record', () => {
    const { events } = runFixture()
    const spawns = events.filter(e => e.type === 'agent_spawn')
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0].payload.isMain, true)
  })

  it('detects the model from turn_context (not session_meta)', () => {
    const { events, state } = runFixture()
    const detects = events.filter(e => e.type === 'model_detected')
    assert.equal(detects.length, 1)
    assert.equal(detects[0].payload.model, 'gpt-5.3-codex')
    assert.equal(state.model, 'gpt-5.3-codex')
  })

  it('filters pure injections (AGENTS.md, environment_context) from user messages', () => {
    const { events } = runFixture()
    const userMessages = events.filter(
      e => e.type === 'message' && e.payload.role === 'user',
    )
    // 3 user messages in the fixture but 2 are pure injections; only the
    // "# Context from my IDE setup:" wrapped one survives.
    assert.equal(userMessages.length, 1)
    assert.equal(
      userMessages[0].payload.content,
      'List files in the current directory.',
    )
  })

  it('skips messages with the developer role', () => {
    const { events } = runFixture()
    const hasDeveloper = events.some(
      e => e.type === 'message' && e.payload.role === 'developer',
    )
    assert.equal(hasDeveloper, false)
  })

  it('extracts the assistant message', () => {
    const { events } = runFixture()
    const asst = events.filter(
      e => e.type === 'message' && e.payload.role === 'assistant',
    )
    assert.equal(asst.length, 1)
    assert.equal(asst[0].payload.content, 'Found 1 file: foo.ts')
  })

  it('emits reasoning from event_msg.agent_reasoning with role=thinking', () => {
    const { events } = runFixture()
    const thinking = events.filter(
      e => e.type === 'message' && e.payload.role === 'thinking',
    )
    assert.equal(thinking.length, 1)
    assert.equal(thinking[0].payload.content, '**Planning directory listing**')
  })

  it('pairs function_call with function_call_output by call_id', () => {
    const { events, state } = runFixture()
    const starts = events.filter(e => e.type === 'tool_call_start' && e.payload.tool === 'exec_command')
    const ends = events.filter(e => e.type === 'tool_call_end' && e.payload.tool === 'exec_command')
    assert.equal(starts.length, 1)
    assert.equal(ends.length, 1)
    assert.ok(!state.pendingToolCalls.has('call-exec-1'), 'pending should be cleared on output')
    // call_id reaches the web view so parallel calls to one tool stay apart (#107)
    assert.equal(starts[0].payload.toolUseId, 'call-exec-1')
    assert.equal(ends[0].payload.toolUseId, 'call-exec-1')
  })

  it('unwraps the nested JSON envelope in function_call_output', () => {
    const { events } = runFixture()
    const end = events.find(e => e.type === 'tool_call_end' && e.payload.tool === 'exec_command')
    assert.ok(end)
    // extractOutputString should unwrap { "output": "..." } to the raw text.
    assert.ok(String(end!.payload.result).includes('total 8'))
  })

  it('handles apply_patch via custom_tool_call with raw patch body', () => {
    const { events, state } = runFixture()
    const starts = events.filter(e => e.type === 'tool_call_start' && e.payload.tool === 'apply_patch')
    const ends = events.filter(e => e.type === 'tool_call_end' && e.payload.tool === 'apply_patch')
    assert.equal(starts.length, 1)
    assert.equal(ends.length, 1)
    assert.ok(!state.pendingToolCalls.has('call-patch-1'))
    assert.equal(starts[0].payload.toolUseId, 'call-patch-1')
    assert.equal(ends[0].payload.toolUseId, 'call-patch-1')
  })

  it('emits WebSearch as a self-contained start+end pair', () => {
    const { events } = runFixture()
    const starts = events.filter(e => e.type === 'tool_call_start' && e.payload.tool === 'WebSearch')
    const ends = events.filter(e => e.type === 'tool_call_end' && e.payload.tool === 'WebSearch')
    assert.equal(starts.length, 1)
    assert.equal(ends.length, 1)
    assert.equal(starts[0].payload.args, 'typescript release notes')
  })

  it('uses last_token_usage from token_count as authoritative context fill', () => {
    const { events, state } = runFixture()
    assert.equal(state.lastReportedTokens, 12000)
    assert.equal(state.reportedContextWindow, 258400)
    // Every context_update after the token_count carries the authoritative
    // tokensMax from model_context_window.
    const updates = events.filter(e => e.type === 'context_update')
    const last = updates[updates.length - 1]
    assert.ok(last)
    assert.equal(last.payload.tokensMax, 258400)
  })

  it('flags the context_update emitted from token_count as authoritative', () => {
    const { events } = runFixture()
    const updates = events.filter(e => e.type === 'context_update')
    const authoritative = updates.filter(e => e.payload.isAuthoritative === true)
    // Exactly one context_update carries the flag — the one emitted directly
    // from handleTokenCount. The UI uses this to smooth the estimate→authority
    // transition instead of jumping.
    assert.equal(authoritative.length, 1)
    assert.equal(authoritative[0].payload.tokens, 12000)
    // Non-authoritative updates must not leak the flag.
    const flagless = updates.filter(e => e.payload.isAuthoritative !== true)
    for (const e of flagless) assert.equal(e.payload.isAuthoritative, undefined)
  })

  it('resets the breakdown on a compacted record', () => {
    const { state } = runFixture()
    // After compaction, reasoning + subagentResults should be zeroed.
    assert.equal(state.contextBreakdown.reasoning, 0)
    assert.equal(state.contextBreakdown.subagentResults, 0)
    // User tokens should reflect the replacement_history summary.
    assert.ok(state.contextBreakdown.userMessages > 0)
  })

  it('tolerates malformed lines and unknown top-level types', () => {
    // The fixture contains one non-JSON line and one unknown_future_type record.
    // Neither should throw or corrupt state; just flow through to the events
    // that follow from valid records.
    const { events } = runFixture()
    // We should still have at least one spawn + model_detected, proving
    // earlier records processed without the bad lines aborting the stream.
    assert.ok(events.some(e => e.type === 'agent_spawn'))
    assert.ok(events.some(e => e.type === 'model_detected'))
  })

  it('tool call counts balance: every start has a matching end', () => {
    const { state } = runFixture()
    // After the fixture, no pending tool calls should remain.
    assert.equal(state.pendingToolCalls.size, 0)
  })

  it('records the label from the first real user prompt', () => {
    const { labels, state } = runFixture()
    assert.ok(labels.length >= 1)
    assert.equal(state.label, 'List files in the current directory.')
  })

  it('only emits model_detected when the model changes', () => {
    // Feed the same turn_context.model twice and confirm a single emit.
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({
      emit: (e) => events.push(e),
      elapsed: () => 0,
    })
    const state = createCodexRolloutState()
    const turn = JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } })
    parser.processLine(turn, state)
    parser.processLine(turn, state)
    const detects = events.filter(e => e.type === 'model_detected')
    assert.equal(detects.length, 1)
  })

  it('tolerates records arriving out of order (turn_context before session_meta)', () => {
    // If Codex ever writes turn_context as the first record, we should still
    // emit agent_spawn (once) and detect the model without crashing.
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({ emit: (e) => events.push(e), elapsed: () => 0 })
    const state = createCodexRolloutState()
    parser.processLine(JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }), state)
    parser.processLine(JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/tmp/x' } }), state)
    const spawns = events.filter(e => e.type === 'agent_spawn')
    const detects = events.filter(e => e.type === 'model_detected')
    assert.equal(spawns.length, 1)
    assert.equal(detects.length, 1)
    assert.equal(detects[0].payload.model, 'gpt-5.3-codex')
  })

  it('leaves an orphaned tool call pending when the output never arrives', () => {
    // A transcript we're tailing mid-turn might have a function_call without
    // its matching function_call_output yet. The start event should emit, the
    // end should not, and the pending map should retain the call so the
    // eventual output still resolves it.
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({ emit: (e) => events.push(e), elapsed: () => 0 })
    const state = createCodexRolloutState()
    parser.processLine(JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/tmp/x' } }), state)
    parser.processLine(JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}', call_id: 'orphan-1' },
    }), state)
    const starts = events.filter(e => e.type === 'tool_call_start')
    const ends = events.filter(e => e.type === 'tool_call_end')
    assert.equal(starts.length, 1)
    assert.equal(ends.length, 0)
    assert.equal(state.pendingToolCalls.size, 1)
    assert.ok(state.pendingToolCalls.has('orphan-1'))
  })

  it('closes calls an aborted turn left open', () => {
    // A finished turn is shown as idle, which closes no tool calls, so the
    // parser must end the ones that will never get output.
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({ emit: (e) => events.push(e), elapsed: () => 0 })
    const state = createCodexRolloutState()
    parser.processLine(JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/tmp/x' } }), state)
    parser.processLine(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }), state)
    parser.processLine(JSON.stringify({
      type: 'response_item',
      payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"sleep 60"}', call_id: 'cut-1' },
    }), state)
    parser.processLine(JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1' } }), state)
    const ends = events.filter(e => e.type === 'tool_call_end')
    assert.deepEqual(ends.map(e => [e.payload.toolUseId, e.payload.result]), [['cut-1', 'Interrupted']])
    assert.equal(state.pendingToolCalls.size, 0)
  })

  it('resets breakdown deterministically across an oversized compaction', () => {
    // Stress the compaction path with a large replacement_history to make
    // sure the per-entry loop doesn't overflow estimation buckets and that
    // non-user/non-tool entries don't leak into counts.
    const events: AgentEvent[] = []
    const parser = new CodexRolloutParser({ emit: (e) => events.push(e), elapsed: () => 0 })
    const state = createCodexRolloutState()
    // Pre-populate some noise in the breakdown so we can verify the reset.
    state.contextBreakdown.reasoning = 9999
    state.contextBreakdown.subagentResults = 8888

    const replacement_history = []
    for (let i = 0; i < 200; i++) {
      replacement_history.push({
        role: 'user',
        content: [{ type: 'input_text', text: `user message ${i} `.repeat(20) }],
      })
      replacement_history.push({
        role: 'tool',
        content: [{ type: 'output_text', text: `tool result ${i} `.repeat(20) }],
      })
      // Noise the handler should ignore — neither user nor tool.
      replacement_history.push({ role: 'assistant', content: [{ type: 'output_text', text: 'ignored' }] })
    }

    parser.processLine(JSON.stringify({ type: 'session_meta', payload: { id: 's1', cwd: '/tmp/x' } }), state)
    parser.processLine(JSON.stringify({ type: 'compacted', payload: { message: '', replacement_history } }), state)

    assert.equal(state.contextBreakdown.reasoning, 0)
    assert.equal(state.contextBreakdown.subagentResults, 0)
    assert.ok(state.contextBreakdown.userMessages > 0)
    assert.ok(state.contextBreakdown.toolResults > 0)
    // Sanity: the bucketed counts are finite and not NaN.
    assert.ok(Number.isFinite(state.contextBreakdown.userMessages))
    assert.ok(Number.isFinite(state.contextBreakdown.toolResults))
  })
})
