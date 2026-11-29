/**
 * A `codex` wrapper for this window's integrated terminals.
 *
 * By default the Codex CLI hands its threads to one shared background daemon,
 * and nothing then ties a thread to the terminal (or VS Code window) it was
 * started from, so window scoping has to hide it. Started with `--no-daemon`,
 * the CLI writes its own thread and it traces back to this window's terminal.
 *
 * VS Code prepends the wrapper's directory to PATH in terminals it starts, so
 * plain `codex` there runs `codex --no-daemon`. Details that matter:
 *  - Every wrapper carries MARKER and skips any `codex` that carries it, so
 *    two wrapper directories on PATH (another VS Code build, a junction) find
 *    the real codex instead of calling each other forever.
 *  - Subcommands that work with the daemon itself (`codex agents`, `queue`,
 *    `remote-control`, ...) are left alone, as are calls that already choose a
 *    server with `--no-daemon` or `--remote`. `--no-daemon` is accepted in
 *    front of every other subcommand.
 *  - PowerShell gets its own codex.ps1, which hands arguments to codex as an
 *    argv. Through codex.cmd they would pass cmd's parser: prompt text could
 *    run commands (`"&cmd&"`) and `%VAR%` would be expanded. The .ps1 is only
 *    written when every installed PowerShell can run scripts, because a
 *    blocked .ps1 is still picked and fails; PowerShell then falls back to
 *    codex.cmd (see README). The .ps1 drops a literal `--`, as npm's does.
 */

import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'

export const MARKER = 'Agent Flow codex --no-daemon wrapper'
/** Marker of the first wrapper version, so one still on PATH is skipped too. */
const OLD_MARKER = 'Agent Flow: runs the Codex CLI'

/** Subcommands that don't start a session, or that talk to the daemon. */
const LEAVE_ALONE = [
  'agents', 'queue', 'remote-control', 'app-server', 'exec-server', 'login', 'logout', 'mcp', 'plugin', 'app',
  'completion', 'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'archive', 'delete', 'unarchive',
  'migrate-rollouts', 'migrate-nfs-db', 'cloud', 'features', 'help',
]

/** cmd.exe, and PowerShell (which runs it as a native command). */
const CMD = `@echo off
rem ${MARKER}: runs the Codex CLI without its shared daemon, so its sessions map to this VS Code window.
setlocal
set "REAL="
rem $PATH: skips the current directory, which cmd's own lookup would try first.
for /f "delims=" %%i in ('"%SystemRoot%\\System32\\where.exe" $PATH:codex 2^>nul') do (
  if not defined REAL (
    if /i "%%~xi"==".exe" set "REAL=%%i"
    if /i "%%~xi"==".com" set "REAL=%%i"
    if /i "%%~xi"==".cmd" findstr /m /c:"${MARKER}" /c:"${OLD_MARKER}" "%%i" >nul 2>&1 || set "REAL=%%i"
    if /i "%%~xi"==".bat" findstr /m /c:"${MARKER}" /c:"${OLD_MARKER}" "%%i" >nul 2>&1 || set "REAL=%%i"
  )
)
if not defined REAL (
  echo codex: not found on PATH 1>&2
  exit /b 1
)
set "FLAG=--no-daemon"
for %%c in (${LEAVE_ALONE.join(' ')}) do if /i "%~1"=="%%c" set "FLAG="
:scan
if "%~1"=="" goto run
if "%~1"=="--" goto run
if "%~1"=="--no-daemon" set "FLAG="
if "%~1"=="--remote" set "FLAG="
shift
goto scan
:run
rem npm's launcher idiom: leaves this file before codex runs, so arguments
rem aren't expanded a second time (as "call" would) and a rewrite of this file
rem while codex runs can't be picked up mid-way.
endlocal & goto #_undefined_# 2>nul || "%REAL%" %FLAG% %*
`

/** POSIX sh: Git Bash on Windows, and macOS/Linux shells. */
const SH = `#!/bin/sh
# ${MARKER}: runs the Codex CLI without its shared daemon, so its sessions map to this VS Code window.
real=
IFS=:
for dir in $PATH; do
  [ -n "$dir" ] && [ -f "$dir/codex" ] && [ -x "$dir/codex" ] || continue
  head -c 512 "$dir/codex" 2>/dev/null | grep -q -e "${MARKER}" -e "${OLD_MARKER}" && continue
  real="$dir/codex"
  break
done
unset IFS
if [ -z "$real" ]; then echo 'codex: not found on PATH' >&2; exit 1; fi
flag=--no-daemon
case "\${1-}" in ${LEAVE_ALONE.join('|')}) flag= ;; esac
for arg in "$@"; do
  case "$arg" in
    --) break ;;
    --no-daemon|--remote|--remote=*) flag= ;;
  esac
done
if [ -n "$flag" ]; then exec "$real" "$flag" "$@"; else exec "$real" "$@"; fi
`

/** PowerShell (pwsh and Windows PowerShell). Only real launchers count as the
 *  real codex: an extensionless file is a sh script PowerShell can't run. */
const POWERSHELL = `# ${MARKER}: runs the Codex CLI without its shared daemon, so its sessions map to this VS Code window.
$real = Get-Command codex -All -CommandType Application, ExternalScript -ErrorAction SilentlyContinue |
  Where-Object { $_.Source -match '\\.(exe|com|cmd|bat|ps1)$' } |
  Where-Object { $_.Source -match '\\.(exe|com)$' -or -not (Select-String -LiteralPath $_.Source -SimpleMatch -Quiet -Pattern '${MARKER}', '${OLD_MARKER}') } |
  Select-Object -First 1
if (-not $real) { [Console]::Error.WriteLine('codex: not found on PATH'); exit 1 }
$leaveAlone = @(${LEAVE_ALONE.map(c => `'${c}'`).join(', ')})
[string[]]$pre = @('--no-daemon')
if ($args.Count -and $leaveAlone -contains "$($args[0])") { $pre = @() }
foreach ($a in $args) {
  $t = "$a"
  if ($t -eq '--') { break }
  if ($t -eq '--no-daemon' -or $t -eq '--remote' -or $t.StartsWith('--remote=')) { $pre = @() }
}
if ($MyInvocation.ExpectingInput) { $input | & $real.Source @pre @args } else { & $real.Source @pre @args }
exit $LASTEXITCODE
`

export interface ShimOptions {
  /** Write codex.ps1 (only when PowerShell can run it). Default: keep what is there. */
  powershellScripts?: boolean
}

/** File name to contents, for the current platform. */
export function codexShimFiles(platform: NodeJS.Platform = process.platform, powershellScripts = false): Record<string, string> {
  if (platform === 'win32') {
    // codex.ps1 for PowerShell, codex.cmd for cmd.exe (and for PowerShell when
    // it can't run scripts), codex for Git Bash.
    return {
      ...(powershellScripts ? { 'codex.ps1': POWERSHELL } : {}),
      'codex.cmd': CMD.replace(/\n/g, '\r\n'),
      codex: SH,
    }
  }
  return { codex: SH }
}

/** Write the wrappers into `dir` and return `dir`. Rewritten each activation,
 *  so an updated extension updates them; written to a temp file and renamed so
 *  a shell starting codex never reads half a file. */
export function installCodexShim(dir: string, platform: NodeJS.Platform = process.platform, options: ShimOptions = {}): string {
  fs.mkdirSync(dir, { recursive: true })
  const ps1 = path.join(dir, 'codex.ps1')
  const powershellScripts = platform === 'win32' && (options.powershellScripts ?? fs.existsSync(ps1))
  for (const [name, contents] of Object.entries(codexShimFiles(platform, powershellScripts))) {
    const file = path.join(dir, name)
    let current: string | undefined
    try { current = fs.readFileSync(file, 'utf8') } catch { /* not written yet */ }
    if (current !== contents) {
      const temp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temp, contents, { mode: 0o755 })
      try { fs.renameSync(temp, file) } catch {
        // Windows refuses to replace a file another process has open.
        fs.rmSync(temp, { force: true })
        fs.writeFileSync(file, contents)
      }
    }
    if (name === 'codex') fs.chmodSync(file, 0o755)
  }
  // A blocked .ps1 would still be picked over codex.cmd, and fail.
  if (!powershellScripts) fs.rmSync(ps1, { force: true })
  return dir
}

/** Whether every installed PowerShell (Windows PowerShell, and pwsh when on
 *  PATH) runs a local script under its own execution policy, as a terminal
 *  would. Tried rather than read from Get-ExecutionPolicy, whose answer
 *  depends on scope, host and module loading. */
export type ScriptPolicy = 'allowed' | 'blocked' | 'unknown'

/** PowerShell's own refusal to run a script, as opposed to a slow or broken host. */
const POLICY_REFUSAL = /running scripts is disabled|is not digitally signed|cannot be loaded because|execution polic/i

export async function powershellRunsScripts(dir: string): Promise<ScriptPolicy> {
  fs.mkdirSync(dir, { recursive: true })
  const probe = path.join(dir, `agent-flow-probe-${process.pid}.ps1`)
  fs.writeFileSync(probe, "Write-Output 'agent-flow-ok'\n")
  const run = (command: string) => new Promise<ScriptPolicy | null>(resolve => {
    execFile(command, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', probe],
      { timeout: 20_000, windowsHide: true }, (err, stdout, stderr) => {
        if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return resolve(null) // not installed
        if (!err && String(stdout).includes('agent-flow-ok')) return resolve('allowed')
        resolve(POLICY_REFUSAL.test(`${stderr}\n${stdout}`) ? 'blocked' : 'unknown')
      })
  })
  try {
    const windowsPowerShell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const found = (await Promise.all([run(windowsPowerShell), run('pwsh')])).filter((r): r is ScriptPolicy => r !== null)
    // One blocked host would pick the .ps1 and fail, so it decides; a timeout
    // or crash proves nothing either way.
    if (found.includes('blocked')) return 'blocked'
    if (found.length > 0 && found.every(r => r === 'allowed')) return 'allowed'
    return 'unknown'
  } finally {
    fs.rmSync(probe, { force: true })
  }
}
