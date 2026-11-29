import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { it } from 'node:test'
import { CodexSessionWatcher } from '../src/codex-session-watcher'
import type { AgentEvent } from '../src/protocol'

const record = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n'
const event = (type: string, fields = {}) => record('event_msg', { type, ...fields })
const item = (type: string, fields = {}) => record('response_item', { type, ...fields })

it('finds nested sessions when the workspace is a filesystem root', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-root-'))
  const dir = path.join(root, ...new Date().toISOString().slice(0, 10).split('-'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'rollout-root.jsonl'), record('session_meta', { cwd: root }))
  const watcher = new CodexSessionWatcher(path.parse(root).root, root)
  t.after(() => { watcher.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  watcher.start()
  assert.deepEqual(watcher.getActiveSessions().map(s => s.id), ['rollout-root'])
})

it('matches a linked workspace and respects the volume’s case sensitivity and directory boundaries', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-paths-'))
  const dir = path.join(root, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'))
  const workspace = path.join(root, 'Project')
  const alternate = path.join(root, 'project')
  const link = path.join(root, 'workspace link')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(workspace)
  const same = fs.existsSync(alternate)
  if (!same) fs.mkdirSync(alternate)
  fs.symlinkSync(workspace, link, process.platform === 'win32' ? 'junction' : 'dir')
  for (const [id, parent] of [['alternate', alternate], ['nested', workspace], ['sibling', workspace + '-other']]) {
    const cwd = path.join(parent, 'sub directory')
    fs.mkdirSync(cwd, { recursive: true })
    fs.writeFileSync(path.join(dir, `rollout-${id}.jsonl`), record('session_meta', { cwd }))
  }
  const watcher = new CodexSessionWatcher(link, path.join(root, 'sessions'))
  t.after(() => { watcher.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
  watcher.start()
  assert.deepEqual(watcher.getActiveSessions().map(s => s.id).sort(), same ? ['rollout-alternate', 'rollout-nested'] : ['rollout-nested'])
})

it('discovers an open Windows rollout with fresh records and an old modification time', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-codex-mtime-'))
  const dir = path.join(root, ...new Date().toISOString().slice(0, 10).split('-'))
  fs.mkdirSync(dir, { recursive: true })
  const old = new Date(Date.now() - 24 * 3600_000)
  const now = new Date()
  for (const [id, timestamp] of [['active', now], ['stale', old]] as const) {
    const file = path.join(dir, `rollout-${id}.jsonl`)
    fs.writeFileSync(file, record('session_meta', { cwd: root }) + JSON.stringify({
      timestamp, type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'x'.repeat(70_000) },
    }) + '\n')
    fs.utimesSync(file, old, old)
  }
  const watcher = new CodexSessionWatcher(root, root)
  t.after(() => {
    watcher.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  watcher.start()
  assert.deepEqual(watcher.getActiveSessions().map(s => [s.id, s.lastActivityTime]), [['rollout-active', now.getTime()]])
})

it('discovers older rollouts resumed before and after startup without opening idle sessions', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-codex-resume-'))
  const old = new Date(Date.now() - 30 * 24 * 3600_000)
  const dir = path.join(root, ...old.toISOString().slice(0, 10).split('-'))
  fs.mkdirSync(dir, { recursive: true })
  const turn = (timestamp: Date, type: string) => JSON.stringify({
    timestamp, type: 'event_msg', payload: { type },
  }) + '\n'
  const setup = record('session_meta', { cwd: root }) + turn(old, 'task_complete')
  for (const label of ['early', 'late', 'idle']) {
    const file = path.join(dir, `rollout-${label}.jsonl`)
    fs.writeFileSync(file, setup + (label === 'early' ? turn(new Date(), 'task_started') : ''))
    fs.utimesSync(file, old, old)
  }
  const watcher = new CodexSessionWatcher(root, root)
  t.after(() => {
    watcher.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const detected = new EventEmitter()
  const ids: string[] = []
  watcher.onSessionDetected(id => { ids.push(id); detected.emit(id) })
  const waitFor = (id: string) => once(detected, id, { signal: AbortSignal.timeout(5000) })
  const early = waitFor('rollout-early')
  watcher.start()
  await early
  assert.ok(watcher.isSessionActive('rollout-early'))
  const late = waitFor('rollout-late')
  fs.appendFileSync(path.join(dir, 'rollout-late.jsonl'), turn(new Date(), 'task_started'))
  await late
  assert.ok(watcher.isSessionActive('rollout-late'))
  assert.deepEqual(ids, ['rollout-early', 'rollout-late'])
})

it('replays a late panel, preserves a partial live call, and ends and resumes the same Codex tab', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-codex-'))
  const dir = path.join(root, ...new Date().toISOString().slice(0, 10).split('-'))
  fs.mkdirSync(dir, { recursive: true })
  const id = '00000000-0000-0000-0000-000000000001'
  const name = (id: string) => path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`)
  const meta = (source: unknown) => record('session_meta', { cwd: root, source })
  fs.writeFileSync(name(id.replace(/1$/, '2')), meta({ subagent: { thread_spawn: { parent_thread_id: id } } }))
  const output = item('function_call_output', { call_id: 'tool', output: [{ type: 'input_text', text: 'résumé' }] })
  const bytes = Buffer.from(output)
  const split = bytes.indexOf(Buffer.from('é')) + 1
  fs.writeFileSync(name(id), meta('vscode') + event('task_started', { turn_id: 'one' })
    + record('turn_context', { model: 'codex-model' })
    + item('message', { role: 'user', content: [
      { text: '# AGENTS.md instructions\n<INSTRUCTIONS>...</INSTRUCTIONS>' },
      { text: '<environment_context>...</environment_context>' }, { text: 'Inspect the project' },
    ] })
    + item('function_call', { call_id: 'tool', name: 'exec_command', arguments: '{"cmd":"pwd"}' }))
  fs.appendFileSync(name(id), bytes.subarray(0, split))
  const watcher = new CodexSessionWatcher(root, root)
  t.after(() => {
    watcher.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const lifecycle: string[] = []
  watcher.onSessionLifecycle(e => lifecycle.push(e.type))
  watcher.start()
  assert.deepEqual(watcher.getActiveSessions().map(s => [s.id, s.label]), [[id, 'Inspect the project']])
  assert.deepEqual(lifecycle, ['started', 'updated'])
  const events: AgentEvent[] = []
  watcher.onEvent(e => events.push(e))
  watcher.replaySessionStart([id])
  assert.ok(events.every(e => e.sessionId === id))
  assert.equal(events[0].type, 'agent_spawn')
  assert.ok(events.some(e => e.payload.model === 'codex-model'))
  assert.equal(events.filter(e => e.type === 'tool_call_start').length, 1)
  assert.equal(events.filter(e => e.type === 'tool_call_end').length, 0)
  assert.deepEqual(lifecycle, ['started', 'updated'])

  const changed = new EventEmitter()
  watcher.onSessionLifecycle(e => changed.emit(e.type))
  const waitFor = (type: string) => once(changed, type, { signal: AbortSignal.timeout(5000) })
  const ended = waitFor('ended')
  fs.appendFileSync(name(id), Buffer.concat([bytes.subarray(split), Buffer.from(event('task_complete', { turn_id: 'one' }))]))
  await ended
  assert.deepEqual(events.filter(e => e.type === 'tool_call_end').map(e => e.payload.result), ['résumé'])
  assert.equal(watcher.isActive(), false)
  const closedReplay: AgentEvent[] = []
  watcher.replaySessionStart([id], e => closedReplay.push(e))
  assert.equal(closedReplay.at(-1)?.type, 'agent_complete')
  assert.equal(lifecycle.at(-1), 'ended')

  const resumed = waitFor('started')
  fs.appendFileSync(name(id), event('task_started', { turn_id: 'two' }) + event('turn_aborted', { turn_id: 'one' }))
  await resumed
  assert.ok(watcher.isSessionActive(id))
  assert.equal(events.filter(e => e.type === 'agent_spawn' && e.payload.isMain).length, 2)
})
