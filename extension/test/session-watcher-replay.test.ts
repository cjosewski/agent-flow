/**
 * Which subagents a SessionWatcher shows, end to end, against a fake
 * ~/.claude/projects tree.
 *
 * replaySessionStart re-sends a session's nodes to a webview that just
 * connected (panel opened, or revived after an extension host restart). It
 * must re-send only subagents that are still running: replaying every
 * subagent ever seen brought back dozens of finished agents as live nodes
 * that never completed. Attach must show what is running, completions must
 * be recognised in every format Claude Code writes them, and a finished
 * subagent must never come back as a live node.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

import type { SessionWatcher as SessionWatcherType } from '../src/session-watcher'
import type { AgentEvent } from '../src/protocol'

// session-watcher.ts imports `vscode`; point it at the shim the relay build uses.
// It also resolves ~/.claude/projects when loaded, so HOME must be set first.
function requireWithVscodeShim<T>(id: string): T {
  const shim = path.resolve(__dirname, '../../scripts/vscode-shim.js')
  const M = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string }
  const original = M._resolveFilename
  M._resolveFilename = function (request: string, ...rest: unknown[]) {
    return request === 'vscode' ? shim : original.call(this, request, ...rest)
  }
  try {
    return require(id) as T
  } finally {
    M._resolveFilename = original
  }
}

const line = (entry: unknown) => JSON.stringify(entry) + '\n'
const userText = (text: string) => ({ type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } })
const agentUse = (id: string, description: string) => ({
  type: 'assistant', uuid: `a-${id}`,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { description, subagent_type: 'general-purpose', prompt: 'go' } }] },
})
const toolResult = (id: string, toolUseResult?: unknown) => ({
  type: 'user', uuid: `r-${id}`,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
  ...(toolUseResult ? { toolUseResult } : {}),
})
const ASYNC = { status: 'async_launched', isAsync: true }
/** An async launch with the agentId that later notifications use as <task-id>. */
const asyncAs = (agentId: string) => ({ status: 'async_launched', isAsync: true, agentId })
const notificationText = (id: string) =>
  `<task-notification>\n<task-id>t</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<result>ok</result>\n</task-notification>`
/** The three ways Claude Code records that a background task finished. */
const notificationAsUser = (id: string) => ({ type: 'user', uuid: `n-${id}`, message: { role: 'user', content: notificationText(id) } })
const notificationAsQueue = (id: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-28T17:00:43.039Z', content: notificationText(id) })
const notificationAsAttachment = (id: string) => ({ type: 'attachment', uuid: `att-${id}`, attachment: { type: 'queued_command', prompt: notificationText(id) } })
const subToolUse = (id: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.ts' } }] } })
const subToolResult = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
const subText = (text: string) => ({ type: 'assistant', uuid: `s-${text}`, message: { role: 'assistant', content: [{ type: 'text', text }] } })

type Subagent = { file: string; description: string; entries: unknown[]; workflowRun?: string }

describe('SessionWatcher subagent lifecycle', () => {
  let home: string
  let projectDir: string
  let SessionWatcher: typeof import('../src/session-watcher').SessionWatcher
  let subagentWatcher: typeof import('../src/subagent-watcher')
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let counter = 0

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-replay-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
    projectDir = path.join(home, '.claude', 'projects', fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, '-'))
    fs.mkdirSync(projectDir, { recursive: true })
    SessionWatcher = requireWithVscodeShim<typeof import('../src/session-watcher')>('../src/session-watcher').SessionWatcher
    subagentWatcher = requireWithVscodeShim<typeof import('../src/subagent-watcher')>('../src/subagent-watcher')
  })

  after(() => {
    process.env.HOME = saved.HOME
    process.env.USERPROFILE = saved.USERPROFILE
    fs.rmSync(home, { recursive: true, force: true })
  })

  /** Write a session and start a watcher on it. Events are filtered to this session. */
  function startSession(mainEntries: unknown[], subagents: Subagent[], opts: { ageMinutes?: number } = {}) {
    const sessionId = `00000000-0000-0000-0000-${String(++counter).padStart(12, '0')}`
    const main = path.join(projectDir, `${sessionId}.jsonl`)
    fs.writeFileSync(main, mainEntries.map(line).join(''))
    const subagentPaths = new Map<string, string>()
    for (const s of subagents) {
      const dir = s.workflowRun
        ? path.join(projectDir, sessionId, 'subagents', 'workflows', s.workflowRun)
        : path.join(projectDir, sessionId, 'subagents')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${s.file}.jsonl`)
      fs.writeFileSync(file, s.entries.map(line).join(''))
      fs.writeFileSync(path.join(dir, `${s.file}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: s.description }))
      if (opts.ageMinutes) {
        const t = (Date.now() - opts.ageMinutes * 60_000) / 1000
        fs.utimesSync(file, t, t)
      }
      subagentPaths.set(s.file, file)
    }
    const watcher: SessionWatcherType = new SessionWatcher()
    const events: AgentEvent[] = []
    watcher.onEvent(e => { if (e.sessionId === sessionId) events.push(e) })
    watcher.start()

    const internals = watcher as unknown as {
      readNewLines(id: string): void
      selfDelegate: Parameters<typeof subagentWatcher.readSubagentNewLines>[0]
      parser: Parameters<typeof subagentWatcher.readSubagentNewLines>[1]
    }
    return {
      watcher,
      events,
      mark: () => events.length,
      spawned: (from = 0) => events.slice(from).filter(e => e.type === 'agent_spawn').map(e => (e.payload as { name: string }).name).sort(),
      completed: (from = 0) => events.slice(from).filter(e => e.type === 'agent_complete').map(e => (e.payload as { name: string }).name).sort(),
      replay: () => { const from = events.length; watcher.replaySessionStart([sessionId]); return events.slice(from).filter(e => e.type === 'agent_spawn').map(e => (e.payload as { name: string }).name).sort() },
      appendMain: (...entries: unknown[]) => { fs.appendFileSync(main, entries.map(line).join('')); internals.readNewLines(sessionId) },
      appendSubagent: (file: string, ...entries: unknown[]) => {
        const p = subagentPaths.get(file)!
        fs.appendFileSync(p, entries.map(line).join(''))
        subagentWatcher.readSubagentNewLines(internals.selfDelegate, internals.parser, p, sessionId)
      },
      scan: () => subagentWatcher.scanSubagentsDir(internals.selfDelegate, internals.parser, sessionId),
      dispose: () => watcher.dispose(),
    }
  }

  it('attaches with the orchestrator and the subagents still running, even between tool calls', () => {
    const s = startSession([
      userText('Start the work'),
      agentUse('toolu_done', 'Finished helper'),
      toolResult('toolu_done', { status: 'completed', content: [] }),
      agentUse('toolu_mid', 'Running mid-tool'),
      toolResult('toolu_mid', ASYNC),
      agentUse('toolu_idle', 'Running between tools'),
      toolResult('toolu_idle', ASYNC),
    ], [
      { file: 'agent-done', description: 'Finished helper', entries: [subToolUse('t1'), subToolResult('t1')] },
      { file: 'agent-mid', description: 'Running mid-tool', entries: [subToolUse('t2')] },
      // Every tool call answered: the model is writing its next turn
      { file: 'agent-idle', description: 'Running between tools', entries: [subToolUse('t3'), subToolResult('t3')] },
    ])
    try {
      assert.deepEqual(s.spawned(), ['Running between tools', 'Running mid-tool', 'orchestrator'])
      assert.deepEqual(s.replay(), ['Running between tools', 'Running mid-tool', 'orchestrator'])
    } finally { s.dispose() }
  })

  for (const [format, notify] of [
    ['a user message', notificationAsUser],
    ['a queue-operation entry', notificationAsQueue],
    ['a queued_command attachment', notificationAsAttachment],
  ] as const) {
    it(`completes a background subagent whose notification is ${format}, and stops replaying it`, () => {
      const s = startSession([userText('go'), agentUse('toolu_bg', 'Background job'), toolResult('toolu_bg', ASYNC)], [
        { file: 'agent-bg', description: 'Background job', entries: [subToolUse('t1')] },
      ])
      try {
        assert.deepEqual(s.replay(), ['Background job', 'orchestrator'])
        const from = s.mark()
        s.appendMain(notify('toolu_bg'))
        assert.deepEqual(s.completed(from), ['Background job'])
        assert.deepEqual(s.replay(), ['orchestrator'])
      } finally { s.dispose() }
    })

    it(`treats a background subagent as finished at attach when its notification is ${format}`, () => {
      const s = startSession([userText('go'), agentUse('toolu_bg', 'Background job'), toolResult('toolu_bg', ASYNC), notify('toolu_bg')], [
        { file: 'agent-bg', description: 'Background job', entries: [subToolUse('t1'), subToolResult('t1')] },
      ])
      try {
        assert.deepEqual(s.spawned(), ['orchestrator'])
        assert.deepEqual(s.replay(), ['orchestrator'])
      } finally { s.dispose() }
    })
  }

  it('completes a replayed Workflow subagent when its Workflow returns, and stops replaying it', () => {
    const s = startSession([
      userText('go'),
      { type: 'assistant', uuid: 'a-wf', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wf', name: 'Workflow', input: {} }] } },
    ], [
      { file: 'agent-a', description: 'review:A', workflowRun: 'wf_1', entries: [subToolUse('t1')] },
    ])
    try {
      assert.deepEqual(s.spawned(), ['orchestrator', 'review:A'])
      // The subagent finishes its own work and goes idle while its siblings run
      s.appendSubagent('agent-a', subToolResult('t1'), subText('done'))
      assert.deepEqual(s.replay(), ['orchestrator', 'review:A'])
      const from = s.mark()
      s.appendMain(toolResult('toolu_wf'))
      assert.deepEqual(s.completed(from), ['review:A'])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('shows a second subagent that reuses a finished one\'s name', () => {
    const s = startSession([userText('go')], [])
    try {
      s.appendMain(agentUse('toolu_1', 'Run tests'), toolResult('toolu_1', { status: 'completed', content: [] }))
      const from = s.mark()
      s.appendMain(agentUse('toolu_2', 'Run tests'))
      assert.deepEqual(s.spawned(from), ['Run tests'])
      assert.deepEqual(s.replay(), ['Run tests', 'orchestrator'])
    } finally { s.dispose() }
  })

  it('shows a new subagent that reuses the name of one that finished before attach', () => {
    const s = startSession([userText('go'), agentUse('toolu_old', 'Run tests'), toolResult('toolu_old', { status: 'completed', content: [] })], [
      { file: 'agent-old', description: 'Run tests', entries: [subToolUse('t1'), subToolResult('t1')] },
    ])
    try {
      const from = s.mark()
      s.appendMain(agentUse('toolu_new', 'Run tests'))
      assert.deepEqual(s.spawned(from), ['Run tests'])
    } finally { s.dispose() }
  })

  // ─── How Claude Code reports that a background agent finished ────────────

  /** A notification as current Claude Code writes it: queue-operation enqueue. */
  const notice = (opts: { toolUseId?: string; taskIds: string[]; status?: string; summary: string; note?: string; usage?: string }) => ({
    type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-28T17:00:43.039Z',
    content: [
      '<task-notification>',
      ...opts.taskIds.map(id => `<task-id>${id}</task-id>`),
      ...(opts.toolUseId ? [`<tool-use-id>${opts.toolUseId}</tool-use-id>`] : []),
      `<status>${opts.status ?? 'completed'}</status>`,
      `<summary>${opts.summary}</summary>`,
      ...(opts.note ? [`<note>${opts.note}</note>`] : []),
      ...(opts.usage ? [`<usage>${opts.usage}</usage>`] : []),
      '</task-notification>',
    ].join('\n'),
  })
  const waitingNotice = (toolUseId: string, taskId: string) => notice({
    toolUseId, taskIds: [taskId], summary: 'Agent "Long job" is waiting on its own background work',
    note: 'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.',
  })
  /** A finish with only the task-id. Each run of an agent reports its own
   *  usage, so a later finish of the same agent is not a copy of an earlier one. */
  const finishedByTaskId = (taskId: string, run = 1) =>
    notice({ taskIds: [taskId], summary: 'Agent "Long job" finished', usage: `<tool_uses>${run}</tool_uses><duration_ms>${run}000</duration_ms>` })
  const taskOutputUse = (id: string, taskId: string) => ({
    type: 'assistant', uuid: `a-${id}`,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'TaskOutput', input: { task_id: taskId, block: true, timeout: 600000 } }] },
  })
  const taskOutputResult = (id: string, taskId: string, retrieval: string, status: string) => ({
    type: 'user', uuid: `r-${id}`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `<retrieval_status>${retrieval}</retrieval_status>\n\n<task_id>${taskId}</task_id>\n\n<task_type>local_agent</task_type>\n\n<status>${status}</status>` }] },
  })

  it('closes a subagent on an interim notice, shows it again when it works again, and closes it on its real finish', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Long job'), toolResult('toolu_bg', asyncAs('agent-long'))], [
      { file: 'agent-agent-long', description: 'Long job', entries: [subToolUse('t1')] },
    ])
    try {
      // "waiting on its own background work": stopped for now (often for good)
      let from = s.mark()
      s.appendMain(waitingNotice('toolu_bg', 'agent-long'))
      assert.deepEqual(s.completed(from), ['Long job'])
      assert.deepEqual(s.replay(), ['orchestrator'])
      // Its background work reports and it carries on
      from = s.mark()
      s.appendSubagent('agent-agent-long', subToolResult('t1'), subText('carrying on'))
      assert.deepEqual(s.spawned(from), ['Long job'])
      assert.deepEqual(s.replay(), ['Long job', 'orchestrator'])
      // The real finish has only the task-id
      from = s.mark()
      s.appendMain(finishedByTaskId('agent-long'))
      assert.deepEqual(s.completed(from), ['Long job'])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('does not reopen a subagent for output it wrote before its interim notice, read only after it', () => {
    // The poll reads the main transcript before subagent transcripts, so the
    // agent's last line can still be unread when its notice is handled
    const at = (iso: string) => ({ timestamp: `2026-11-28T${iso}Z` })
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Long job'), toolResult('toolu_bg', asyncAs('agent-long'))], [
      { file: 'agent-agent-long', description: 'Long job', entries: [subToolUse('t1')] },
    ])
    try {
      const file = path.join(projectDir, s.events[0].sessionId!, 'subagents', 'agent-agent-long.jsonl')
      fs.appendFileSync(file, line({ ...subToolResult('t1'), ...at('10:00:00') }) + line({ ...subText('last words'), ...at('10:00:01') }))
      s.appendMain({ ...waitingNotice('toolu_bg', 'agent-long'), ...at('10:00:02') })
      let from = s.mark()
      s.appendSubagent('agent-agent-long')
      assert.deepEqual(s.spawned(from), [])
      assert.deepEqual(s.replay(), ['orchestrator'])
      // Output written after the notice does reopen it
      from = s.mark()
      s.appendSubagent('agent-agent-long', { ...subText('carrying on'), ...at('10:05:00') })
      assert.deepEqual(s.spawned(from), ['Long job'])
    } finally { s.dispose() }
  })

  it('does not revive a Workflow subagent for output it wrote before its run finished, read only after it', () => {
    const at = (iso: string) => ({ timestamp: `2026-11-28T${iso}Z` })
    const wfUse = { type: 'assistant', uuid: 'a-wf', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wf', name: 'Workflow', input: {} }] } }
    const s = startSession([userText('go'), wfUse, toolResult('toolu_wf', { status: 'async_launched', runId: 'wf_r', taskId: 'wr1' })], [
      { file: 'agent-r', description: 'impl:R', workflowRun: 'wf_r', entries: [subToolUse('t1')] },
    ])
    try {
      const file = path.join(projectDir, s.events[0].sessionId!, 'subagents', 'workflows', 'wf_r', 'agent-r.jsonl')
      fs.appendFileSync(file, line({ ...subToolResult('t1'), ...at('10:00:00') }) + line({ ...subText('done'), ...at('10:00:01') }))
      s.appendMain({ ...notice({ taskIds: ['wr1'], toolUseId: 'toolu_wf', summary: 'Dynamic workflow "r" completed' }), ...at('10:00:02') })
      assert.deepEqual(s.completed(), ['impl:R'])
      const from = s.mark()
      s.appendSubagent('agent-r')
      assert.deepEqual(s.spawned(from), [])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('closes nothing twice when the real finish follows an interim notice with no work in between', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Long job'), toolResult('toolu_bg', asyncAs('agent-long'))], [
      { file: 'agent-agent-long', description: 'Long job', entries: [subToolUse('t1')] },
    ])
    try {
      const from = s.mark()
      s.appendMain(waitingNotice('toolu_bg', 'agent-long'), finishedByTaskId('agent-long'))
      assert.deepEqual(s.completed(from), ['Long job'])
    } finally { s.dispose() }
  })

  it('does not show a subagent at attach after only an interim notice, until it works again', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Long job'), toolResult('toolu_bg', asyncAs('agent-long')), waitingNotice('toolu_bg', 'agent-long')], [
      { file: 'agent-agent-long', description: 'Long job', entries: [subToolUse('t1'), subToolResult('t1')] },
    ])
    try {
      assert.deepEqual(s.spawned(), ['orchestrator'])
      const from = s.mark()
      s.appendSubagent('agent-agent-long', subText('carrying on'))
      assert.deepEqual(s.spawned(from), ['Long job'])
    } finally { s.dispose() }
  })

  it('does not show a background subagent left waiting long ago, until it writes again', () => {
    // No finish recorded, and its transcript untouched for an hour: its
    // work was lost (e.g. the session restarted)
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Long job'), toolResult('toolu_bg', asyncAs('agent-long'))], [
      { file: 'agent-agent-long', description: 'Long job', entries: [subToolUse('t1'), subToolResult('t1')] },
    ], { ageMinutes: 60 })
    try {
      assert.deepEqual(s.spawned(), ['orchestrator'])
      assert.deepEqual(s.replay(), ['orchestrator'])
      const from = s.mark()
      s.appendSubagent('agent-agent-long', subToolUse('t2'))
      assert.deepEqual(s.spawned(from), ['Long job'])
    } finally { s.dispose() }
  })

  for (const [what, finish] of [
    ['a notice with only its task-id', [finishedByTaskId('agent-x')]],
    ['a "didn\'t finish before the previous session ended" notice', [notice({ taskIds: ['agent-x'], status: 'stopped', summary: 'Background agent "Job" didn\'t finish before the previous session ended' })]],
    ['a batch notice listing many task-ids', [notice({ taskIds: ['agent-other', 'agent-x'], status: 'failed', summary: '2 background agent task(s) from the previous session have no completion record. They were marked failed.' })]],
    ['a TaskOutput result', [taskOutputUse('toolu_out', 'agent-x'), taskOutputResult('toolu_out', 'agent-x', 'success', 'completed')]],
  ] as const) {
    it(`completes a background subagent reported finished by ${what}, live and at attach`, () => {
      const launch = [userText('go'), agentUse('toolu_bg', 'Job'), toolResult('toolu_bg', asyncAs('agent-x'))]
      const files: Subagent[] = [{ file: 'agent-x', description: 'Job', entries: [subToolUse('t1'), subToolResult('t1')] }]
      const live = startSession(launch, files)
      try {
        const from = live.mark()
        live.appendMain(...finish)
        assert.deepEqual(live.completed(from), ['Job'])
        assert.deepEqual(live.replay(), ['orchestrator'])
      } finally { live.dispose() }

      const attached = startSession([...launch, ...finish], files)
      try {
        assert.deepEqual(attached.spawned(), ['orchestrator'])
      } finally { attached.dispose() }
    })
  }

  it('completes a background subagent stopped with TaskStop, live and at attach', () => {
    const stopUse = { type: 'assistant', uuid: 'a-stop', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_stop', name: 'TaskStop', input: { task_id: 'agent-x' } }] } }
    const stopResult = toolResult('toolu_stop', { message: 'Successfully stopped task: agent-x (Job)' })
    const launch = [userText('go'), agentUse('toolu_bg', 'Job'), toolResult('toolu_bg', asyncAs('agent-x'))]
    const files: Subagent[] = [{ file: 'agent-agent-x', description: 'Job', entries: [subToolUse('t1')] }]
    const live = startSession(launch, files)
    try {
      const from = live.mark()
      live.appendMain(stopUse, stopResult)
      assert.deepEqual(live.completed(from), ['Job'])
    } finally { live.dispose() }
    const attached = startSession([...launch, stopUse, stopResult], files)
    try {
      assert.deepEqual(attached.spawned(), ['orchestrator'])
    } finally { attached.dispose() }
  })

  it('does not count a failed TaskStop as a stop', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Job'), toolResult('toolu_bg', asyncAs('agent-x'))], [
      { file: 'agent-agent-x', description: 'Job', entries: [subToolUse('t1')] },
    ])
    try {
      const from = s.mark()
      s.appendMain(
        { type: 'assistant', uuid: 'a-stop', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_stop', name: 'TaskStop', input: { task_id: 'agent-x' } }] } },
        toolResult('toolu_stop', 'Error: No task found with ID: agent-x'),
      )
      assert.deepEqual(s.completed(from), [])
    } finally { s.dispose() }
  })

  it('keeps a background subagent running when TaskOutput times out', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Job'), toolResult('toolu_bg', asyncAs('agent-x'))], [
      { file: 'agent-x', description: 'Job', entries: [subToolUse('t1')] },
    ])
    try {
      const from = s.mark()
      s.appendMain(taskOutputUse('toolu_out', 'agent-x'), taskOutputResult('toolu_out', 'agent-x', 'timeout', 'running'))
      assert.deepEqual(s.completed(from), [])
      assert.deepEqual(s.replay(), ['Job', 'orchestrator'])
    } finally { s.dispose() }
  })

  // ─── Finished subagents resumed with SendMessage ────────────────────────

  const sendMessageUse = (id: string, to: string) => ({
    type: 'assistant', uuid: `a-${id}`,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to, message: 'one more thing' } }] },
  })
  const resumedResult = (id: string, agentId: string) => toolResult(id, { success: true, message: `Resuming agent ${agentId.slice(0, 7)}`, resumedAgentId: agentId, revivedAgentId: agentId })

  it('shows a finished background subagent again while SendMessage has it resumed', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Fix task'), toolResult('toolu_bg', asyncAs('agent-fix')), finishedByTaskId('agent-fix')], [
      { file: 'agent-agent-fix', description: 'Fix task', entries: [subToolUse('t1'), subToolResult('t1')] },
    ])
    try {
      assert.deepEqual(s.spawned(), ['orchestrator'])
      let from = s.mark()
      s.appendMain(sendMessageUse('toolu_send', 'agent-fix'), resumedResult('toolu_send', 'agent-fix'))
      assert.deepEqual(s.spawned(from), ['Fix task'])
      assert.deepEqual(s.replay(), ['Fix task', 'orchestrator'])
      from = s.mark()
      s.appendMain(finishedByTaskId('agent-fix', 2))
      assert.deepEqual(s.completed(from), ['Fix task'])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('shows a resumed subagent at attach until its next finish', () => {
    const history = [
      userText('go'), agentUse('toolu_bg', 'Fix task'), toolResult('toolu_bg', asyncAs('agent-fix')), finishedByTaskId('agent-fix'),
      sendMessageUse('toolu_send', 'agent-fix'), resumedResult('toolu_send', 'agent-fix'),
    ]
    const files: Subagent[] = [{ file: 'agent-agent-fix', description: 'Fix task', entries: [subToolUse('t1'), subToolResult('t1'), subToolUse('t2')] }]
    const running = startSession(history, files)
    try {
      assert.deepEqual(running.spawned(), ['Fix task', 'orchestrator'])
    } finally { running.dispose() }
    const finishedAgain = startSession([...history, finishedByTaskId('agent-fix', 2)], files)
    try {
      assert.deepEqual(finishedAgain.spawned(), ['orchestrator'])
    } finally { finishedAgain.dispose() }
  })

  it('does not let a late copy of an earlier finish close a subagent SendMessage just resumed', () => {
    // Claude Code writes each notice up to three times; the attachment copy
    // of the first finish can land after the resume
    const firstFinish = notice({ taskIds: ['agent-fix'], toolUseId: 'toolu_bg', summary: 'Agent "Fix task" finished' })
    const firstFinishCopy = { type: 'attachment', uuid: 'att-copy', attachment: { type: 'queued_command', prompt: (firstFinish as { content: string }).content } }
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Fix task'), toolResult('toolu_bg', asyncAs('agent-fix'))], [
      { file: 'agent-agent-fix', description: 'Fix task', entries: [subToolUse('t1')] },
    ])
    try {
      s.appendMain(firstFinish)
      s.appendMain(sendMessageUse('toolu_send', 'agent-fix'), resumedResult('toolu_send', 'agent-fix'))
      let from = s.mark()
      s.appendMain(firstFinishCopy)
      assert.deepEqual(s.completed(from), [])
      assert.deepEqual(s.replay(), ['Fix task', 'orchestrator'])
      // Its real second finish (new usage) closes it
      from = s.mark()
      s.appendMain(notice({ taskIds: ['agent-fix'], toolUseId: 'toolu_send', summary: 'Agent "Fix task" finished', usage: '<tool_uses>9</tool_uses><duration_ms>81234</duration_ms>' }))
      assert.deepEqual(s.completed(from), ['Fix task'])
    } finally { s.dispose() }
  })

  it('treats a late copy of an earlier finish the same way at attach', () => {
    const firstFinish = notice({ taskIds: ['agent-fix'], toolUseId: 'toolu_bg', summary: 'Agent "Fix task" finished' })
    const firstFinishCopy = { type: 'attachment', uuid: 'att-copy', attachment: { type: 'queued_command', prompt: (firstFinish as { content: string }).content } }
    const s = startSession([
      userText('go'), agentUse('toolu_bg', 'Fix task'), toolResult('toolu_bg', asyncAs('agent-fix')), firstFinish,
      sendMessageUse('toolu_send', 'agent-fix'), resumedResult('toolu_send', 'agent-fix'), firstFinishCopy,
    ], [{ file: 'agent-agent-fix', description: 'Fix task', entries: [subToolUse('t1'), subToolResult('t1'), subToolUse('t2')] }])
    try {
      assert.deepEqual(s.spawned(), ['Fix task', 'orchestrator'])
    } finally { s.dispose() }
  })

  it('does not add a node for a message to a subagent that is still running', () => {
    const s = startSession([userText('go'), agentUse('toolu_bg', 'Fix task'), toolResult('toolu_bg', asyncAs('agent-fix'))], [
      { file: 'agent-agent-fix', description: 'Fix task', entries: [subToolUse('t1')] },
    ])
    try {
      const from = s.mark()
      s.appendMain(sendMessageUse('toolu_send', 'agent-fix'), toolResult('toolu_send', { success: true, message: 'Message queued' }))
      assert.deepEqual(s.spawned(from), [])
      s.appendMain(finishedByTaskId('agent-fix'))
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  // ─── Names shared by several subagents ──────────────────────────────────

  it('keeps replaying a subagent while another with the same name finishes', () => {
    const s = startSession([userText('go')], [])
    try {
      s.appendMain(agentUse('toolu_1', 'Scoped re-review d20 T7 round'), toolResult('toolu_1', asyncAs('agent-1')))
      s.appendMain(agentUse('toolu_2', 'Scoped re-review d20 T7 round'), toolResult('toolu_2', asyncAs('agent-2')))
      s.appendMain(finishedByTaskId('agent-1'))
      assert.deepEqual(s.replay(), ['Scoped re-review d20 T7 round', 'orchestrator'])
      s.appendMain(finishedByTaskId('agent-2'))
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('shows a later Workflow subagent that reuses a finished one\'s name', () => {
    const wfUse = (id: string) => ({ type: 'assistant', uuid: `a-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Workflow', input: {} }] } })
    const s = startSession([userText('go'), wfUse('toolu_wf1')], [
      { file: 'agent-a1', description: 'review:spec', workflowRun: 'wf_1', entries: [subToolUse('t1')] },
    ])
    try {
      assert.deepEqual(s.spawned(), ['orchestrator', 'review:spec'])
      s.appendSubagent('agent-a1', subToolResult('t1'), subText('done'))
      s.appendMain(toolResult('toolu_wf1'))
      assert.deepEqual(s.completed(), ['review:spec'])
      // A second run reuses the label
      const dir = path.join(projectDir, s.events[0].sessionId!, 'subagents', 'workflows', 'wf_2')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'agent-a2.jsonl'), line(subToolUse('t2')))
      fs.writeFileSync(path.join(dir, 'agent-a2.meta.json'), JSON.stringify({ agentType: 'workflow-subagent', description: 'review:spec' }))
      const from = s.mark()
      s.appendMain(wfUse('toolu_wf2'))
      s.scan()
      assert.deepEqual(s.spawned(from), ['review:spec'])
    } finally { s.dispose() }
  })

  it('does not spawn a finished subagent whose transcript is found only after it finished', () => {
    const s = startSession([userText('go')], [])
    try {
      // A quick foreground subagent: launch and result in one read
      s.appendMain(agentUse('toolu_q', 'Quick look'), toolResult('toolu_q', { status: 'completed', content: [] }))
      // Its transcript, interrupted mid-tool, is discovered afterwards
      const dir = path.join(projectDir, s.events[0].sessionId!, 'subagents')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'agent-q.jsonl'), line(subToolUse('t9')))
      fs.writeFileSync(path.join(dir, 'agent-q.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Quick look' }))
      const from = s.mark()
      s.scan()
      assert.deepEqual(s.spawned(from), [])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('does not revive a killed Workflow run\'s subagent from the interrupt lines written after the kill', () => {
    const wfUse = { type: 'assistant', uuid: 'a-wf', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wf', name: 'Workflow', input: {} }] } }
    const wfLaunch = toolResult('toolu_wf', { status: 'async_launched', taskType: 'local_workflow', runId: 'wf_k', taskId: 'wk1' })
    const s = startSession([userText('go'), wfUse, wfLaunch], [
      { file: 'agent-k', description: 'impl:A', workflowRun: 'wf_k', entries: [subToolUse('t1')] },
    ])
    try {
      assert.deepEqual(s.spawned(), ['impl:A', 'orchestrator'])
      s.appendMain(notice({ taskIds: ['wk1'], toolUseId: 'toolu_wf', status: 'killed', summary: 'Task "review" was stopped by the user' }))
      assert.deepEqual(s.completed(), ['impl:A'])
      const from = s.mark()
      s.appendSubagent('agent-k',
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'The user doesn\'t want to proceed with this tool use.', is_error: true }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
      )
      assert.deepEqual(s.spawned(from), [])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('does not show a Workflow subagent left mid-tool by an old cancelled run', () => {
    const s = startSession([userText('go')], [
      { file: 'agent-old', description: 'impl:cancelled', workflowRun: 'wf_old', entries: [subToolUse('t1')] },
    ], { ageMinutes: 60 })
    try {
      assert.deepEqual(s.spawned(), ['orchestrator'])
    } finally { s.dispose() }
  })

  it('does not bring back a subagent that finished before attach when its transcript grows again', () => {
    // e.g. SendMessage resumes it: its completion notice carries the
    // SendMessage id, so a node spawned here would never complete
    const s = startSession([userText('go'), agentUse('toolu_old', 'Apply fixes'), toolResult('toolu_old', { status: 'completed', content: [] })], [
      { file: 'agent-old', description: 'Apply fixes', entries: [subToolUse('t1'), subToolResult('t1'), subText('first report')] },
    ])
    try {
      const from = s.mark()
      s.appendSubagent('agent-old', subToolUse('t2'))
      assert.deepEqual(s.spawned(from), [])
      assert.deepEqual(s.replay(), ['orchestrator'])
    } finally { s.dispose() }
  })
})
