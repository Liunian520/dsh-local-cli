/** Optional smoke test. Only synthetic prompts in a fresh directory.
 * Local API stubs exercise real Codex stdout, including resume.
 * Agy has no endpoint override here, so give it invalid input, never a prompt.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { text } from 'node:stream/consumers'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { environment, invocation, executable } from '../lib/commands.mjs'
import { diagnostic, runLines } from '../lib/runner.mjs'
import { codexRpc } from '../lib/codex.mjs'
import { translate } from '../lib/stream.mjs'

async function reply(req, res, paced) {
  req.resume()
  if (!req.url.includes('/responses')) {
    res.writeHead(404)
    return res.end('{}')
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type, fields) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  }
  const item = { id: 'msg_local', type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: 'LOCAL_OK', annotations: [] }] }
  event('response.created', { response: { id: 'resp_test', output: [], status: 'in_progress' } })
  event('response.output_item.added', { output_index: 0, item: { ...item, content: [] } })
  for (const delta of paced ? 'LOCAL_OK' : ['LOCAL_', 'OK']) {
    if (paced) await delay(1000)
    if (res.destroyed) return
    event('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta })
  }
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', { response: { id: 'resp_test', status: 'completed', output: [item],
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })
  res.end()
}

for (const provider of ['cli-codex', 'cli-agy']) {
  test(provider + ' · installed binary', { timeout: 200000 }, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'DSH 测试 CLI-'))
    let paced = false
    const server = createServer((req, res) => reply(req, res, paced))
    t.after(async () => {
      server.closeAllConnections()
      server.close()
      // Windows can keep a CLI helper's working directory locked after stdio closes.
      await rm(cwd, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 30 : 3 })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port
    const env = environment(provider)
    const command = executable(provider)
    const opts = { provider, cwd, prompt: 'Local smoke test', permission: 'read-only', model: 'default' }
    if (provider === 'cli-codex') {
      env.CODEX_HOME = cwd
      // A fresh home can otherwise trigger a marketplace clone during a local test.
      await writeFile(join(cwd, 'config.toml'), '[features]\nplugins = false\napps = false\n')
      opts.model = 'gpt-5.4'
      opts.effort = 'low'
    }
    for (let turn = 1; turn <= 2; turn++) {
      const { args, input } = invocation(opts)
      if (provider === 'cli-codex') args.splice(1, 0,
        '-c', 'model_provider="localtest"', '-c', 'model_providers.localtest={name="Local",base_url="' + url + '/v1",wire_api="responses"}')
      const child = spawn(command.file, [...command.prefix, ...args], {
        env, cwd, timeout: 45000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      })
      const closed = once(child, 'close')
      const out = text(child.stdout)
      const err = text(child.stderr)
      child.stdin.end(provider === 'cli-agy' ? '{"event":"invalid_test_event"}\n' : input)
      const [code] = await closed
      const lines = (await out).trim().split(/\r?\n/)
      const stderr = diagnostic(await err)
      if (provider === 'cli-agy') {
        assert.match(lines.at(-1).slice(-400) + stderr, /invalid_test_event|unknown event|unsupported event|invalid event|expected.*user/i)
        return
      }
      assert.equal(code, 0, stderr + ' ' + diagnostic(lines.at(-1)))
      const chunks = await Array.fromAsync(translate(lines, { provider }, new AbortController().signal))
      assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'LOCAL_OK')
      const id = chunks.at(-1).replayState.response.cliId
      if (turn === 2) assert.equal(id, opts.resume)
      opts.resume = id
    }
    if (provider === 'cli-codex') {
      const before = process.env.CODEX_HOME
      process.env.CODEX_HOME = cwd
      delete opts.resume
      try {
        for (const permission of ['read-only', 'workspace-write']) {
          const args = ['app-server', '--stdio', '-c', 'mcp_servers={}',
            ...(process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : []),
            '-c', 'model_provider="localtest"',
            '-c', 'model_providers.localtest={name="Local",base_url="' + url + '/v1",wire_api="responses"}']
          const signal = AbortSignal.timeout(45000)
          const rpc = codexRpc({ ...opts, permission })
          // Exercise the real app-server with a stream longer than the idle limit.
          paced = !!opts.resume
          const timeoutMs = paced ? 5000 : 45000
          const start = performance.now()
          const frames = runLines({ command, provider, cwd, args, rpc, signal, timeoutMs })
          const chunks = await Array.fromAsync(translate(frames, { provider }, signal))
          const deltas = chunks.filter(c => c.type === 'text-delta').map(c => c.text)
          assert.equal(deltas.join(''), 'LOCAL_OK')
          if (paced) {
            const elapsed = Math.round(performance.now() - start)
            assert(elapsed > timeoutMs && deltas.length > 1)
            t.diagnostic('Codex: ' + deltas.length + ' deltas, ' + elapsed + ' ms total, ' + timeoutMs + ' ms idle limit')
          } else assert.deepEqual(deltas, ['LOCAL_', 'OK'])
          const id = chunks.at(-1).replayState.response.cliId
          if (opts.resume) assert.equal(id, opts.resume)
          opts.resume = id
        }
      } finally {
        if (before == null) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = before
      }
    }
  })
}
