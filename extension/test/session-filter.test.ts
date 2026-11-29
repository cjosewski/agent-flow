/**
 * The session filter both watchers take on top of their folder scoping (the
 * VS Code extension passes "started from this window"). A rejected session
 * must not attach, and must attach on rescan() once the filter accepts it.
 *
 * Runs against a fake HOME: session-watcher.ts resolves ~/.claude/projects
 * when it loads, so HOME is set before it is required.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import Module from 'node:module'

import type { SessionWatcher as SessionWatcherType } from '../src/session-watcher'
import { CodexSessionWatcher } from '../src/codex-session-watcher'

const line = (entry: unknown) => JSON.stringify(entry) + '\n'

describe('SessionWatcher session filter', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let home: string
  let projectDir: string
  let SessionWatcher: typeof import('../src/session-watcher').SessionWatcher

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-filter-'))
    process.env.HOME = home
    process.env.USERPROFILE = home
    // The shim's workspace is process.cwd().
    projectDir = path.join(home, '.claude', 'projects', fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, '-'))
    fs.mkdirSync(projectDir, { recursive: true })
    const shim = path.resolve(__dirname, '../../scripts/vscode-shim.js')
    const M = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string }
    const original = M._resolveFilename
    M._resolveFilename = function (request: string, ...rest: unknown[]) {
      return request === 'vscode' ? shim : original.call(this, request, ...rest)
    }
    try { SessionWatcher = (require('../src/session-watcher') as typeof import('../src/session-watcher')).SessionWatcher }
    finally { M._resolveFilename = original }
  })

  after(() => {
    process.env.HOME = saved.HOME
    process.env.USERPROFILE = saved.USERPROFILE
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('skips sessions the filter rejects and attaches them on rescan once accepted', () => {
    const mine = '00000000-0000-0000-0000-0000000000a1'
    const theirs = '00000000-0000-0000-0000-0000000000b2'
    for (const id of [mine, theirs]) {
      fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), line({ type: 'user', uuid: `u-${id}`, message: { role: 'user', content: 'hi' } }))
    }
    const owned = new Set([mine])
    const watcher: SessionWatcherType = new SessionWatcher()
    const started: string[] = []
    watcher.onSessionLifecycle(e => { if (e.type === 'started') started.push(e.sessionId) })
    watcher.setSessionFilter(id => owned.has(id))
    watcher.start()
    try {
      assert.deepEqual(watcher.getActiveSessions().map(s => s.id), [mine])
      watcher.rescan()
      assert.deepEqual(watcher.getActiveSessions().map(s => s.id), [mine], 'still rejected')

      owned.add(theirs)
      watcher.rescan()
      assert.deepEqual(watcher.getActiveSessions().map(s => s.id).sort(), [mine, theirs])
      assert.deepEqual(started, [mine, theirs])

      // Attached sessions stay when the filter changes its mind (e.g. the
      // process exited): the tab ends on the normal idle timeout instead.
      owned.clear()
      watcher.rescan()
      assert.deepEqual(watcher.getActiveSessions().map(s => s.id).sort(), [mine, theirs])
    } finally { watcher.dispose() }
  })
})

describe('CodexSessionWatcher session filter', () => {
  const record = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n'

  it('skips threads the filter rejects, reports them, and attaches them on rescan once accepted', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-codex-filter-'))
    const dir = path.join(root, ...new Date().toISOString().slice(0, 10).split('-'))
    fs.mkdirSync(dir, { recursive: true })
    const mine = '00000000-0000-0000-0000-0000000000c3'
    const theirs = '00000000-0000-0000-0000-0000000000d4'
    const elsewhere = '00000000-0000-0000-0000-0000000000e5'
    for (const id of [mine, theirs]) {
      fs.writeFileSync(path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`), record('session_meta', { cwd: root }))
    }
    // Another workspace: neither attached nor reported as hidden.
    fs.writeFileSync(path.join(dir, `rollout-2026-01-01T00-00-00-${elsewhere}.jsonl`), record('session_meta', { cwd: path.join(os.tmpdir(), 'not-this-workspace') }))

    const owned = new Set([mine])
    const watcher = new CodexSessionWatcher(root, root)
    t.after(() => { watcher.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
    watcher.setSessionFilter(id => owned.has(id))
    let hiddenChanges = 0
    watcher.onHiddenSessionsChange(() => hiddenChanges++)
    watcher.start()

    assert.deepEqual(watcher.getActiveSessions().map(s => s.id), [mine])
    assert.deepEqual(watcher.hiddenSessionIds(), [theirs])
    assert.equal(hiddenChanges, 1, 'reported once for the whole scan')
    watcher.rescan()
    assert.deepEqual(watcher.getActiveSessions().map(s => s.id), [mine], 'still rejected')
    assert.equal(hiddenChanges, 1, 'an unchanged set is not reported again')

    owned.add(theirs)
    watcher.rescan()
    assert.deepEqual(watcher.getActiveSessions().map(s => s.id).sort(), [mine, theirs])
    assert.deepEqual(watcher.hiddenSessionIds(), [])
    assert.equal(hiddenChanges, 2)
  })

  it('reports a rejected thread that goes idle', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-codex-idle-'))
    const dir = path.join(root, ...new Date().toISOString().slice(0, 10).split('-'))
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'rollout-2026-01-01T00-00-00-00000000-0000-0000-0000-0000000000f6.jsonl')
    fs.writeFileSync(file, record('session_meta', { cwd: root }))
    const watcher = new CodexSessionWatcher(root, root)
    t.after(() => { watcher.dispose(); fs.rmSync(root, { recursive: true, force: true }) })
    watcher.setSessionFilter(() => false)
    let hiddenChanges = 0
    watcher.onHiddenSessionsChange(() => hiddenChanges++)
    watcher.start()
    assert.equal(watcher.hiddenSessionIds().length, 1)

    const old = new Date(Date.now() - 24 * 3600_000)
    fs.utimesSync(file, old, old)
    watcher.rescan()
    assert.deepEqual(watcher.hiddenSessionIds(), [])
    assert.equal(hiddenChanges, 2, 'rejected, then aged out')
  })
})
