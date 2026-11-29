const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { createInterface } = require('node:readline')
const { test } = require('node:test')

test('standalone Codex dashboard replays a session and streams a native shell result', { timeout: 30_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-flow-cli-'))
  const workspace = path.join(root, 'project with spaces')
  const home = path.join(root, 'codex home')
  const dir = path.join(home, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'))
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(workspace)
  const file = path.join(dir, 'rollout-smoke.jsonl')
  const append = (type, payload) => fs.appendFileSync(file, JSON.stringify({ timestamp: new Date(), type, payload }) + '\n')
  append('session_meta', { cwd: workspace })
  append('event_msg', { type: 'task_started' })
  append('response_item', { type: 'message', role: 'user', content: [{ text: 'Watch my shell' }] })

  const reservation = net.createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const app = spawn(process.execPath, [path.join(__dirname, '../dist/app.js'), '--port', String(port), '--no-open'], {
    cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: home, AGENT_FLOW_RUNTIME: 'codex', DO_NOT_TRACK: '1' },
  })
  const stopped = once(app, 'exit')
  t.after(async () => {
    app.kill()
    await stopped
    fs.rmSync(root, { recursive: true, force: true })
  })
  let listening = false
  for await (const line of createInterface({ input: app.stdout })) {
    if (line.includes('Server running at')) { listening = true; break }
  }
  assert.ok(listening, 'standalone server exited before listening')
  const url = 'http://127.0.0.1:' + port
  assert.equal((await fetch(url + '/index.js')).status, 200)
  const req = http.get(url + '/events', { signal: AbortSignal.timeout(15_000) })
  const [response] = await once(req, 'response')
  const argv = process.platform === 'win32'
    ? ['powershell.exe', '-NoProfile', '-Command', "Write-Output 'shell probe'; exit 7"]
    : [process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '-lc', 'echo "shell probe"; exit 7']
  let replayed = false
  let started = false
  try {
    for await (const line of createInterface({ input: response })) {
      if (!line.startsWith('data: ')) continue
      const msg = JSON.parse(line.slice(6))
      const events = msg.events || (msg.event ? [msg.event] : [])
      for (const e of events) {
        if (e.type === 'message' && e.payload.content === 'Watch my shell' && !replayed) {
          replayed = true
          const probe = spawnSync(argv[0], argv.slice(1), { cwd: workspace, encoding: 'utf8', windowsHide: true })
          assert.equal(probe.status, 7)
          append('event_msg', { type: 'item_completed', item: {
            type: 'CommandExecution', id: 'exec-probe', command: argv, cwd: workspace,
            aggregated_output: probe.stdout, exit_code: probe.status, status: 'failed',
          } })
        }
        if (e.payload.toolUseId !== 'exec-probe') continue
        if (e.type === 'tool_call_start') {
          assert.deepEqual(e.payload.inputData, { command: argv.at(-1), workdir: workspace })
          started = true
        }
        if (e.type === 'tool_call_end') {
          assert.ok(replayed && started)
          assert.equal(e.payload.exitCode, 7)
          assert.equal(e.payload.isError, true)
          assert.match(e.payload.result, /shell probe/)
          return
        }
      }
    }
    assert.fail('stream closed before the command completed')
  } finally { response.destroy(); req.destroy() }
})
