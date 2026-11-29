/**
 * Which sessions WindowOwnership says belong to this window, against a fake
 * process tree and fake ~/.claude/sessions and thread-writer-locks folders.
 * Nothing here reads the real ~/.claude or ~/.codex.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { WindowOwnership, WindowsOwnershipPlatform, ProcessSnapshot } from '../src/window-ownership'
import type { OwnershipPlatform, ProcessInfo } from '../src/window-ownership'

// Process tree of the scenarios below: [pid, ppid, start ms].
const EXTHOST = 100
const SHELL = 200 // this window's terminal shell
const OTHER_SHELL = 300 // another window's terminal shell
const EXTERNAL_SHELL = 400 // Windows Terminal
const DAEMON = 500
const PROCS: Array<[number, number, number]> = [
  [1, 0, 1],
  [10, 1, 10], // pty host, shared by every window
  [EXTHOST, 1, 100],
  [SHELL, 10, 200],
  [OTHER_SHELL, 10, 300],
  [EXTERNAL_SHELL, 1, 400],
  [DAEMON, 0, 500], // parent gone
  [110, EXTHOST, 110], // Claude Code extension's claude
  [120, EXTHOST, 120], // Codex extension's app-server
  [210, SHELL, 210], // claude in this window's terminal
  [220, SHELL, 220], // codex --no-daemon in this window's terminal
  [310, OTHER_SHELL, 310], // claude in another window
  [410, EXTERNAL_SHELL, 410], // claude in an external terminal
  [420, EXTERNAL_SHELL, 420], // codex --no-daemon in an external terminal
]
const CODEX_THREADS = ['codex-extension', 'codex-terminal', 'codex-external', 'codex-daemon', 'codex-released']

class FakePlatform implements OwnershipPlatform {
  procs = new Map<number, ProcessInfo>(PROCS.map(([pid, ppid, start]) => [pid, { ppid, start }]))
  holders = new Map<string, number[]>([
    ['codex-extension', [120]],
    ['codex-terminal', [220]],
    ['codex-external', [420]],
    ['codex-daemon', [DAEMON]],
  ])
  commands = new Map<number, string>([
    [DAEMON, 'codex.exe app-server --listen unix:// --managed-daemon'],
    [120, 'codex.exe app-server'],
    [220, 'codex.exe --no-daemon'],
    [420, 'codex.exe --no-daemon'],
  ])
  fail = false
  failHolders = false
  disposed = false
  snapshotCalls = 0
  holderCalls: string[][] = []
  commandLineCalls: number[][] = []
  async snapshot() {
    this.snapshotCalls++
    if (this.fail) throw new Error('helper died')
    return new Map(this.procs)
  }
  async lockHolders(paths: string[]) {
    this.holderCalls.push(paths.map(p => path.basename(p)))
    if (this.fail || this.failHolders) throw new Error('lock probe timed out')
    return new Map(paths.map(p => [p, this.holders.get(path.basename(p, '.lock')) ?? []]))
  }
  async commandLines(pids: number[]) {
    this.commandLineCalls.push(pids)
    return new Map(pids.filter(p => this.commands.has(p)).map(p => [p, this.commands.get(p)!]))
  }
  dispose() { this.disposed = true }
}

describe('WindowOwnership', () => {
  let root: string
  let claudeDir: string
  let locksDir: string

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-ownership-'))
    claudeDir = path.join(root, 'sessions')
    locksDir = path.join(root, 'thread-writer-locks')
    fs.mkdirSync(claudeDir)
    fs.mkdirSync(locksDir)
    const claude = (pid: number, sessionId: string, startedAt = pid + 5) =>
      fs.writeFileSync(path.join(claudeDir, `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: root, startedAt }))
    claude(110, 'claude-extension')
    claude(210, 'claude-terminal')
    claude(310, 'claude-other-window')
    claude(410, 'claude-external')
    claude(999, 'claude-exited') // stale file: pid 999 is not running
    for (const id of [...CODEX_THREADS, '.coordination']) fs.writeFileSync(path.join(locksDir, `${id}.lock`), '')
  })

  after(() => fs.rmSync(root, { recursive: true, force: true }))

  function create(platform: OwnershipPlatform | null, opts: {
    roots?: () => Iterable<number> | Promise<Iterable<number>>
    candidates?: string[]
  } = {}) {
    return new WindowOwnership({
      platform,
      roots: opts.roots ?? (() => [EXTHOST, SHELL]),
      claudeSessionsDir: claudeDir,
      codexLocksDir: locksDir,
      codexCandidates: () => opts.candidates ?? CODEX_THREADS,
      intervalMs: 60_000,
    })
  }
  const ownedClaude = (o: WindowOwnership) =>
    ['claude-extension', 'claude-terminal', 'claude-other-window', 'claude-external', 'claude-exited'].filter(id => o.isClaudeSessionOwned(id))
  const ownedCodex = (o: WindowOwnership) => CODEX_THREADS.filter(id => o.isCodexThreadOwned(id))

  it('owns nothing until the first refresh', () => {
    const ownership = create(new FakePlatform())
    assert.deepEqual(ownership.state('claude'), { status: 'pending' })
    assert.deepEqual(ownership.state('codex'), { status: 'pending' })
    assert.deepEqual(ownedClaude(ownership), [])
    assert.deepEqual(ownedCodex(ownership), [])
    ownership.dispose()
  })

  it('owns sessions under the extension host and this window\'s terminal shells only', async () => {
    const ownership = create(new FakePlatform())
    await ownership.refresh()
    assert.deepEqual(ownership.state('claude'), { status: 'ok' })
    assert.deepEqual(ownership.state('codex'), { status: 'ok' })
    assert.deepEqual(ownedClaude(ownership), ['claude-extension', 'claude-terminal'])
    assert.deepEqual(ownedCodex(ownership), ['codex-extension', 'codex-terminal'])
    ownership.dispose()
  })

  it('reports threads written by the shared Codex daemon, and only those', async () => {
    const ownership = create(new FakePlatform())
    await ownership.refresh()
    assert.deepEqual([...ownership.daemonThreadIds()], ['codex-daemon'])
    ownership.dispose()
  })

  it('never owns a daemon thread, even when the daemon descends from this window', async () => {
    // The daemon's launcher `codex` still runs in this window's terminal.
    const platform = new FakePlatform()
    platform.procs.set(DAEMON, { ppid: 220, start: 500 })
    const ownership = create(platform)
    await ownership.refresh()
    assert.equal(ownership.isCodexThreadOwned('codex-daemon'), false)
    assert.deepEqual([...ownership.daemonThreadIds()], ['codex-daemon'])
    assert.equal(ownership.isCodexThreadOwned('codex-terminal'), true)
    ownership.dispose()
  })

  it('never owns a thread whose holder\'s command line can\'t be read', async () => {
    const platform = new FakePlatform()
    platform.commands.delete(220)
    const ownership = create(platform)
    await ownership.refresh()
    assert.equal(ownership.isCodexThreadOwned('codex-terminal'), false)
    assert.equal(ownership.isCodexThreadOwned('codex-extension'), true)
    // Unreadable is remembered for a while rather than asked for each pass.
    const asked = platform.commandLineCalls.flat().filter(pid => pid === 220).length
    await ownership.refresh()
    assert.equal(platform.commandLineCalls.flat().filter(pid => pid === 220).length, asked)
    assert.equal(ownership.isCodexThreadOwned('codex-terminal'), false)
    ownership.dispose()
  })

  it('probes only candidate threads, and nothing without candidates', async () => {
    const none = new FakePlatform()
    const idle = create(none, { candidates: [] })
    await idle.refresh()
    assert.deepEqual(none.holderCalls, [], 'no candidates: no lock probe')
    assert.deepEqual(idle.state('codex'), { status: 'ok' })
    assert.deepEqual(ownedClaude(idle), ['claude-extension', 'claude-terminal'])
    idle.dispose()

    const some = new FakePlatform()
    // A thread without a lock file, a dot-file and a path are never probed.
    const ownership = create(some, { candidates: ['codex-terminal', 'no-lock', '.coordination', '../codex-daemon'] })
    await ownership.refresh()
    assert.deepEqual(some.holderCalls, [['codex-terminal.lock']])
    assert.deepEqual(ownedCodex(ownership), ['codex-terminal'])
    ownership.dispose()
  })

  it('re-probes a thread another process holds once that process exits or the lock file changes', async () => {
    const platform = new FakePlatform()
    const ownership = create(platform, { candidates: ['codex-daemon', 'codex-released'] })
    await ownership.refresh()
    assert.deepEqual(platform.holderCalls, [['codex-daemon.lock', 'codex-released.lock']])
    await ownership.refresh()
    // Held by the live daemon: not probed again. Held by nobody: cheap, probed.
    assert.deepEqual(platform.holderCalls.at(-1), ['codex-released.lock'])
    assert.deepEqual([...ownership.daemonThreadIds()], ['codex-daemon'])
    platform.procs.delete(DAEMON)
    await ownership.refresh()
    assert.deepEqual(platform.holderCalls.at(-1), ['codex-daemon.lock', 'codex-released.lock'], 'the holder exited')
    platform.procs.set(DAEMON, { ppid: 0, start: 500 })
    await ownership.refresh()
    assert.deepEqual(platform.holderCalls.at(-1), ['codex-released.lock'])
    // A new lock file: the thread was released and taken again.
    const lock = path.join(locksDir, 'codex-daemon.lock')
    fs.rmSync(lock)
    fs.writeFileSync(lock, '')
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(lock, later, later)
    await ownership.refresh()
    assert.deepEqual(platform.holderCalls.at(-1), ['codex-daemon.lock', 'codex-released.lock'], 'the lock file changed')
    ownership.dispose()
  })

  it('keeps Claude ownership when the Codex lock probe fails', async () => {
    const platform = new FakePlatform()
    platform.failHolders = true
    const ownership = create(platform)
    await ownership.refresh()
    assert.deepEqual(ownership.state('claude'), { status: 'ok' })
    assert.deepEqual(ownedClaude(ownership), ['claude-extension', 'claude-terminal'])
    assert.equal(ownership.state('codex').status, 'unavailable')
    assert.match(ownership.state('codex').reason ?? '', /lock probe timed out/)
    assert.deepEqual(ownedCodex(ownership), [])
    ownership.dispose()
  })

  it('ignores a stale session file whose pid is not running or belongs to a newer process', async () => {
    // Even with the dead pid as a root, its leftover file must not count.
    const platform = new FakePlatform()
    const ownership = create(platform, { roots: () => [EXTHOST, SHELL, 999] })
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-exited'), false)
    // pid 210 reused by a process started after the session file's process.
    platform.procs.set(210, { ppid: SHELL, start: 10_000 })
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), false)
    ownership.dispose()
  })

  it('matches a Windows procStart against the process creation time', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-procstart-'))
    // FILETIME of 2026-11-29T00:00:00.000Z, as Claude Code writes it on Windows.
    const startMs = Date.UTC(2026, 10, 29)
    const procStart = (BigInt(startMs) * BigInt(10000) + BigInt('116444736000000000')).toString()
    fs.writeFileSync(path.join(dir, '210.json'), JSON.stringify({ pid: 210, sessionId: 'claude-win', procStart, pidDomain: 'win32:host', startedAt: startMs + 1500 }))
    const platform = new FakePlatform()
    platform.procs.set(210, { ppid: SHELL, start: startMs })
    const ownership = new WindowOwnership({ platform, roots: () => [SHELL], claudeSessionsDir: dir, codexLocksDir: locksDir })
    try {
      await ownership.refresh()
      assert.equal(ownership.isClaudeSessionOwned('claude-win'), true)
      platform.procs.set(210, { ppid: SHELL, start: startMs + 50 })
      await ownership.refresh()
      assert.equal(ownership.isClaudeSessionOwned('claude-win'), false, 'a different process with the same pid')
    } finally { ownership.dispose(); fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('uses a relaunched terminal\'s new shell pid, read on every refresh', async () => {
    const platform = new FakePlatform()
    let roots = [EXTHOST, OTHER_SHELL] // stand-in: the terminal's first shell
    const ownership = create(platform, { roots: async () => roots })
    let changes = 0
    ownership.onDidChange(() => changes++)
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), false)
    roots = [EXTHOST, SHELL] // relaunched: same terminal, new shell
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), true)
    assert.equal(ownership.isClaudeSessionOwned('claude-other-window'), false)
    const before = changes
    await ownership.refresh()
    assert.equal(changes, before, 'an unchanged refresh fires nothing')
    ownership.dispose()
  })

  it('drops a root whose pid now names a different process', async () => {
    const platform = new FakePlatform()
    const ownership = create(platform)
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), true)
    // The shell exited and Windows gave its pid to another process (here,
    // say, another window's shell): its children must not become ours.
    platform.procs.set(SHELL, { ppid: 10, start: 9_000 })
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), false)
    assert.equal(ownership.isClaudeSessionOwned('claude-extension'), true)
    // Still reported, still not a root, even once the old start time would match.
    platform.procs.set(SHELL, { ppid: 10, start: 200 })
    await ownership.refresh()
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), false)
    ownership.dispose()
  })

  it('becomes unavailable and owns nothing when the platform fails from the start', async () => {
    const platform = new FakePlatform()
    platform.fail = true
    const ownership = create(platform)
    await ownership.refresh()
    for (const runtime of ['claude', 'codex'] as const) {
      assert.equal(ownership.state(runtime).status, 'unavailable')
      assert.match(ownership.state(runtime).reason ?? '', /helper died/)
    }
    assert.deepEqual(ownedClaude(ownership), [])
    assert.deepEqual(ownedCodex(ownership), [])
    assert.deepEqual([...ownership.daemonThreadIds()], [])
    ownership.dispose()
  })

  it('rides out a brief failure, then gives up, then recovers', async () => {
    const platform = new FakePlatform()
    const ownership = create(platform)
    await ownership.refresh()
    platform.fail = true
    await ownership.refresh()
    await ownership.refresh()
    assert.equal(ownership.state('claude').status, 'ok', 'two failures in a row keep the last result')
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), true)
    await ownership.refresh()
    assert.equal(ownership.state('claude').status, 'unavailable')
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), false)
    platform.fail = false
    await ownership.refresh()
    assert.equal(ownership.state('claude').status, 'ok')
    assert.equal(ownership.isClaudeSessionOwned('claude-terminal'), true)
    ownership.dispose()
  })

  it('is unavailable on an unsupported platform', () => {
    const ownership = create(null)
    ownership.start()
    assert.equal(ownership.state('claude').status, 'unavailable')
    assert.equal(ownership.state('codex').status, 'unavailable')
    assert.ok(ownership.state('claude').reason)
    ownership.dispose()
  })

  it('does not hang on a cycle in the parent map', () => {
    const procs = new Map<number, ProcessInfo>([[1, { ppid: 2 }], [2, { ppid: 3 }], [3, { ppid: 1 }], [4, { ppid: 4 }]])
    const tree = new ProcessSnapshot(procs, new Set([EXTHOST]))
    assert.equal(tree.isOwned(1), false)
    assert.equal(tree.isOwned(4), false)
    assert.equal(tree.isOwned(5), false)
  })

  it('coalesces overlapping refreshes and stops on dispose', async () => {
    const platform = new FakePlatform()
    const ownership = create(platform)
    await Promise.all([ownership.refresh(), ownership.refresh(), ownership.refresh()])
    assert.equal(platform.snapshotCalls, 2, 'one pass, plus one more for the calls made during it')
    ownership.dispose()
    assert.equal(platform.disposed, true)
    await ownership.refresh()
    assert.equal(platform.snapshotCalls, 2)
  })
})

// The helper's request handling, with a stand-in for PowerShell: a Node script
// that answers each holders request after `delay` ms per path.
describe('WindowsOwnershipPlatform requests', () => {
  const fakeHelper = (delayPerPathMs: number, exitAfter = Infinity) => [
    '-e',
    `let n = 0; require('readline').createInterface({ input: process.stdin }).on('line', l => {
      const r = JSON.parse(l)
      const reply = () => { process.stdout.write(JSON.stringify({ id: r.id, holders: r.paths.map(() => []) }) + '\\n'); if (++n >= ${exitAfter === Infinity ? 'Infinity' : exitAfter}) process.exit(0) }
      setTimeout(reply, ${delayPerPathMs} * r.paths.length)
    })`,
  ]

  /** Answers snapshots at once, listing itself (ppid 999) under a small
   *  tree; never answers a holders request. */
  const hungLocks = [
    '-e',
    `require('readline').createInterface({ input: process.stdin }).on('line', l => {
      const r = JSON.parse(l)
      if (r.op === 'snapshot') process.stdout.write(JSON.stringify({ id: r.id, procs: [[1000, 0, 0], [1100, 1000, 0], [process.pid, 999, 0]] }) + '\\n')
    })`,
  ]
  const helperPid = (procs: Map<number, ProcessInfo>) => [...procs].find(([, info]) => info.ppid === 999)?.[0]
  const hungOptions = { command: process.execPath, args: hungLocks, requestTimeoutMs: 200, perPathTimeoutMs: 0, startTimeoutMs: 1500, restartDelayMs: 50 }

  it('keeps the snapshot helper running when a lock probe times out', { timeout: 30_000 }, async t => {
    const platform = new WindowsOwnershipPlatform(hungOptions)
    t.after(() => platform.dispose())
    const snapshotHelper = helperPid(await platform.snapshot())
    assert.ok(snapshotHelper)
    await assert.rejects(platform.lockHolders(['a.lock']), /lock helper did not answer in time/)
    assert.equal(helperPid(await platform.snapshot()), snapshotHelper, 'not restarted')
    await assert.rejects(platform.lockHolders(['a.lock']))
    assert.equal(helperPid(await platform.snapshot()), snapshotHelper, 'not restarted')
  })

  it('keeps Claude ownership through repeated lock probe timeouts', { timeout: 30_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-hung-'))
    fs.mkdirSync(path.join(dir, 'sessions'))
    fs.mkdirSync(path.join(dir, 'locks'))
    fs.writeFileSync(path.join(dir, 'sessions', '1100.json'), JSON.stringify({ pid: 1100, sessionId: 'claude-here' }))
    fs.writeFileSync(path.join(dir, 'locks', 'thread-x.lock'), '')
    const ownership = new WindowOwnership({
      platform: new WindowsOwnershipPlatform(hungOptions), roots: () => [1000],
      claudeSessionsDir: path.join(dir, 'sessions'), codexLocksDir: path.join(dir, 'locks'),
      codexCandidates: () => ['thread-x'],
    })
    t.after(() => { ownership.dispose(); fs.rmSync(dir, { recursive: true, force: true }) })
    for (let i = 0; i < 5; i++) {
      await ownership.refresh()
      assert.deepEqual(ownership.state('claude'), { status: 'ok' }, `refresh ${i + 1}`)
      assert.equal(ownership.isClaudeSessionOwned('claude-here'), true)
    }
    assert.equal(ownership.state('codex').status, 'unavailable')
    assert.match(ownership.state('codex').reason ?? '', /lock helper/)
  })

  it('gives a holders request time for each path', { timeout: 30_000 }, async t => {
    const platform = new WindowsOwnershipPlatform({
      command: process.execPath, args: fakeHelper(150), requestTimeoutMs: 400, perPathTimeoutMs: 300, startTimeoutMs: 400,
    })
    t.after(() => platform.dispose())
    // 6 paths take 900ms: past the 400ms base, within 400 + 6 × 300.
    const paths = ['a', 'b', 'c', 'd', 'e', 'f']
    const holders = await platform.lockHolders(paths)
    assert.deepEqual([...holders.keys()], paths)
  })

  it('times out a request past its scaled budget', { timeout: 30_000 }, async t => {
    const platform = new WindowsOwnershipPlatform({
      command: process.execPath, args: fakeHelper(500), requestTimeoutMs: 200, perPathTimeoutMs: 100, startTimeoutMs: 200,
    })
    t.after(() => platform.dispose())
    await assert.rejects(platform.lockHolders(['a', 'b']), /did not answer in time/)
  })

  it('waits longer before each respawn of a helper that keeps exiting', { timeout: 30_000 }, async t => {
    const platform = new WindowsOwnershipPlatform({
      command: process.execPath, args: fakeHelper(0, 1), restartDelayMs: 500,
    })
    t.after(() => platform.dispose())
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    await platform.lockHolders(['a']) // answers, then exits
    await sleep(250)
    await assert.rejects(platform.lockHolders(['a']), /restarting the lock helper/)
    await sleep(400)
    await platform.lockHolders(['a']) // 500ms passed: respawned; exits again
    await sleep(600)
    await assert.rejects(platform.lockHolders(['a']), /restarting the lock helper/, 'the second wait is 1000ms')
    await sleep(600)
    await platform.lockHolders(['a'])
  })
})

// The real helper, on its own temp lock file only: never ~/.codex.
describe('WindowsOwnershipPlatform', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  it('finds this process in the tree and as the holder of a file it has open', { timeout: 60_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-rm-'))
    const lock = path.join(dir, 'thread-ä.lock')
    const fd = fs.openSync(lock, 'w')
    const idle = path.join(dir, 'idle.lock')
    fs.writeFileSync(idle, '')
    const platform = new WindowsOwnershipPlatform()
    t.after(() => { platform.dispose(); fs.closeSync(fd); fs.rmSync(dir, { recursive: true, force: true }) })

    const tree = await platform.snapshot()
    assert.equal(tree.get(process.pid)?.ppid, process.ppid)
    const start = tree.get(process.pid)?.start ?? 0
    assert.ok(Math.abs(start - (Date.now() - process.uptime() * 1000)) < 5000, `creation time ${start} is when this process started`)
    const holders = await platform.lockHolders([lock, idle])
    assert.deepEqual(holders.get(lock), [process.pid])
    assert.deepEqual(holders.get(idle), [])
    const lines = await platform.commandLines([process.pid])
    assert.match(lines.get(process.pid) ?? '', /node/i)
  })
})
