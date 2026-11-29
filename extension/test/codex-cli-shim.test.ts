/**
 * The `codex` wrappers put on PATH in this window's terminals: each must run
 * the real codex (never itself or another wrapper) with `--no-daemon` in
 * front, pass arguments, piped input and the exit code through untouched, and
 * leave commands alone that don't start a session or already pick a server.
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, SpawnSyncOptions } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { codexShimFiles, installCodexShim, powershellRunsScripts } from '../src/codex-cli-shim'

const isWindows = process.platform === 'win32'

/** Git Bash's sh on Windows, the system sh elsewhere. */
function findSh(): string | null {
  if (!isWindows) return '/bin/sh'
  const candidates = [
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Git', 'bin', 'sh.exe'),
  ]
  return candidates.find(c => fs.existsSync(c)) ?? null
}

interface Seen { argv: string[]; stdin: string }

describe('codex --no-daemon wrapper', () => {
  let root: string
  let env: NodeJS.ProcessEnv
  /** Same, with a second wrapper directory first on PATH. */
  let twoWrappersEnv: NodeJS.ProcessEnv
  /** A wrapper directory that has the PowerShell wrapper. */
  let psEnv: NodeJS.ProcessEnv

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-shim-')))
    const shimDir = installCodexShim(path.join(root, 'shim'))
    const otherShimDir = installCodexShim(path.join(root, 'other build'))
    const psShimDir = installCodexShim(path.join(root, 'shim ps'), process.platform, { powershellScripts: true })
    const realDir = path.join(root, 'real')
    fs.mkdirSync(realDir)
    // Stand-in for the real codex: reports what it got, exits with FAKE_EXIT.
    const fake = path.join(realDir, 'fake.js')
    fs.writeFileSync(fake, `let stdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', d => { stdin += d })
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin }))
  process.exit(Number(process.env.FAKE_EXIT || 0))
})
`)
    const node = process.execPath
    fs.writeFileSync(path.join(realDir, 'codex'), `#!/bin/sh\nexec "${node.replace(/\\/g, '/')}" "${fake.replace(/\\/g, '/')}" "$@"\n`)
    fs.chmodSync(path.join(realDir, 'codex'), 0o755)
    if (isWindows) {
      // Shaped like npm's own codex.cmd.
      fs.writeFileSync(path.join(realDir, 'codex.cmd'),
        `@echo off\r\nendlocal & goto #_undefined_# 2>nul || "${node}" "${fake}" %*\r\n`)
      // And like npm's codex.ps1, which PowerShell prefers in the same folder.
      fs.writeFileSync(path.join(realDir, 'codex.ps1'),
        `if ($MyInvocation.ExpectingInput) { $input | & '${node}' '${fake}' @args } else { & '${node}' '${fake}' @args }\r\nexit $LASTEXITCODE\r\n`)
    }
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') ?? 'PATH'
    const withPath = (dirs: string[]) => {
      const e: NodeJS.ProcessEnv = { ...process.env }
      for (const k of Object.keys(e)) if (k.toLowerCase() === 'path') delete e[k]
      e[pathKey] = [...dirs, process.env[pathKey]].join(path.delimiter)
      return e
    }
    env = withPath([shimDir, realDir])
    twoWrappersEnv = withPath([otherShimDir, shimDir, realDir])
    psEnv = withPath([psShimDir, realDir])
  })

  after(() => fs.rmSync(root, { recursive: true, force: true }))

  const parse = (out: { stdout: string; status: number | null }): Seen & { status: number | null } =>
    ({ ...JSON.parse(out.stdout || '{"argv":[],"stdin":""}'), status: out.status })

  it('writes the wrappers for this platform and restores an edited one', () => {
    const dir = installCodexShim(path.join(root, 'install'))
    const names = Object.keys(codexShimFiles()).sort()
    assert.deepEqual(names, isWindows ? ['codex', 'codex.cmd'] : ['codex'])
    for (const name of names) assert.ok(fs.existsSync(path.join(dir, name)))
    fs.writeFileSync(path.join(dir, 'codex'), 'stale')
    installCodexShim(dir)
    assert.equal(fs.readFileSync(path.join(dir, 'codex'), 'utf8'), codexShimFiles().codex)
    const ps1 = path.join(dir, 'codex.ps1')
    assert.equal(fs.existsSync(ps1), false, 'no .ps1 until PowerShell is known to run scripts')
    installCodexShim(dir, process.platform, { powershellScripts: true })
    assert.equal(fs.existsSync(ps1), isWindows)
    installCodexShim(dir)
    assert.equal(fs.existsSync(ps1), isWindows, 'the last answer stands until the next check')
    installCodexShim(dir, process.platform, { powershellScripts: false })
    assert.equal(fs.existsSync(ps1), false, 'a .ps1 PowerShell would refuse to run is removed')
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')), [], 'no temp files left behind')
  })

  /** Shared expectations for one shell; `run` takes the argv to type. */
  type Run = (args: string[], opts?: SpawnSyncOptions & { input?: string }) => { stdout: string; status: number | null }
  /** `caret` is an argument with ^ in it: cmd treats a bare ^ as its escape
   *  character, so from PowerShell (which only quotes arguments with spaces)
   *  it must contain a space to survive, exactly as with npm's codex.cmd. */
  function checks(run: Run, caret = 'x^y', baseEnv = env) {
    assert.deepEqual(parse(run(['-m', 'o3', 'make it 100% wide', caret, 'a & b'])).argv,
      ['--no-daemon', '-m', 'o3', 'make it 100% wide', caret, 'a & b'])
    assert.deepEqual(parse(run(['resume', '--last'])).argv, ['--no-daemon', 'resume', '--last'])
    assert.deepEqual(parse(run(['--remote', 'ws://x'])).argv, ['--remote', 'ws://x'])
    assert.deepEqual(parse(run(['--no-daemon', 'hi'])).argv, ['--no-daemon', 'hi'])
    // Talks to the daemon itself: left alone.
    assert.deepEqual(parse(run(['agents'])).argv, ['agents'])
    assert.deepEqual(parse(run(['queue', 'msg'])).argv, ['queue', 'msg'])
    // Piped input and the exit code come through.
    const piped = parse(run(['exec', '-'], { input: 'hello\n', env: { ...baseEnv, FAKE_EXIT: '7' } }))
    assert.deepEqual(piped.argv, ['--no-daemon', 'exec', '-'])
    assert.match(piped.stdin, /^hello\r?\n$/)
    assert.equal(piped.status, 7)
  }

  const sh = findSh()
  it('sh', { skip: !sh && 'no sh' }, () => {
    const run = (args: string[], opts: SpawnSyncOptions = {}) =>
      spawnSync(sh!, ['-c', 'codex "$@"', 'codex', ...args], { env, encoding: 'utf8', timeout: 20_000, ...opts }) as { stdout: string; status: number | null }
    checks(run)
    // A prompt that happens to read like the flag isn't the flag.
    assert.deepEqual(parse(run(['exec', '--', '--remote'])).argv, ['--no-daemon', 'exec', '--', '--remote'])
    assert.deepEqual(parse(run(['hi'], { env: twoWrappersEnv })).argv, ['--no-daemon', 'hi'], 'two wrappers on PATH')
  })

  it('cmd', { skip: !isWindows && 'Windows only' }, () => {
    const quote = (a: string) => /[\s&^%|<>]/.test(a) ? `"${a}"` : a
    // Typed as a terminal would pass it: Node otherwise escapes the quotes.
    const run = (args: string[], opts: SpawnSyncOptions = {}) => spawnSync('cmd.exe',
      ['/d', '/s', '/c', `"codex ${args.map(quote).join(' ')}"`],
      { env, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 20_000, ...opts }) as { stdout: string; status: number | null }
    checks(run)
    assert.deepEqual(parse(run(['hi'], { env: twoWrappersEnv })).argv, ['--no-daemon', 'hi'], 'two wrappers on PATH')
  })

  const powershell = (host: string, policy: string, baseEnv: NodeJS.ProcessEnv): Run => (args, opts = {}) => {
    const quote = (a: string) => `'${a.replace(/'/g, "''")}'`
    const line = (opts.input !== undefined ? `$input | ` : '') + `codex ${args.map(quote).join(' ')}; exit $LASTEXITCODE`
    return spawnSync(host, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', policy, '-Command', line],
      { env: baseEnv, encoding: 'utf8', timeout: 30_000, ...opts }) as { stdout: string; status: number | null }
  }
  const hasPwsh = isWindows && spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0

  for (const host of ['powershell.exe', ...(hasPwsh ? ['pwsh'] : [])]) {
    it(`PowerShell wrapper (${host}): prompt text reaches codex as an argument`, { skip: !isWindows && 'Windows only' }, () => {
      const run = powershell(host, 'Bypass', psEnv)
      checks(run, 'x^y', psEnv)
      // Through cmd's parser this created the file and expanded the variable.
      const marker = path.join(root, `INJECTED-${host}.txt`)
      const injection = `q "&type nul>${marker}&rem "`
      const got = parse(run(['exec', injection])).argv
      assert.equal(fs.existsSync(marker), false, 'prompt text must never run a command')
      // Exactly what PowerShell hands any program run directly: Windows
      // PowerShell 5.1 splits arguments with inner quotes for every native
      // command, pwsh 7 keeps them whole.
      const direct = spawnSync(host, ['-NoProfile', '-NonInteractive', '-Command',
        `& '${process.execPath}' '${path.join(root, 'real', 'fake.js')}' --no-daemon exec '${injection.replace(/'/g, "''")}'`],
        { env: psEnv, encoding: 'utf8', input: '' })
      assert.deepEqual(got, parse(direct).argv)
      assert.deepEqual(parse(run(['exec', 'show %PATH% literally'])).argv, ['--no-daemon', 'exec', 'show %PATH% literally'])
    })
  }

  it('PowerShell falls back to codex.cmd when scripts are blocked', { skip: !isWindows && 'Windows only' }, () => {
    // No .ps1 in this wrapper directory, as when the policy check failed.
    checks(powershell('powershell.exe', 'Restricted', env), 'raise x^y to 2')
  })

  it('tells whether PowerShell runs scripts, and cleans up its probe', { skip: !isWindows && 'Windows only' }, async () => {
    const dir = path.join(root, 'probe')
    // Both hosts on a developer or CI machine run local scripts.
    assert.equal(await powershellRunsScripts(dir), 'allowed')
    assert.deepEqual(fs.readdirSync(dir), [])
  })
})
