import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const plugin = await import(process.env.DSH_CLI_ENTRY || '../index.mjs')

const packages = process.env.DSH_PACKAGES
const load = name => import(pathToFileURL(join(packages, name, 'lib', 'index.js')))
const fixture = fileURLToPath(new URL('./fixture-cli.mjs', import.meta.url))

test('DSH · real Cordis, session persistence, native agent loop, simulated CLI binaries', {
  skip: (!packages || !existsSync(join(packages, 'dsh-agent-loop/lib/index.js'))) && 'set DSH_PACKAGES to use the installed DSH runtime',
  timeout: 30000,
}, async t => {
  const { Context, Service } = await load('cordis')
  const { createUserMessage } = await load('dsh-llm')
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'DSH 测试-'))
  // Keep model discovery away from the developer's personal Codex cache.
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = root
  t.after(async () => {
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const mount = async (name, config = {}) => {
    const mod = await load('dsh-' + name)
    await ctx.plugin(mod.default ?? mod, config).await()
  }
  await mount('session-persistence-jsonl', { root })
  for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'agent',
    'system-prompt', 'tools', 'tool-registry-native', 'agent-loop', 'user-approval']) await mount(name)
  await ctx.plugin(class Shell extends Service {
    constructor(ctx) { super(ctx, 'shell') }
    get sandboxMode() { return 'read-only' }
  }).await()
  await mount('permission-presets', { defaultPreset: 'read-only', presets: {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  } })
  const fiber = ctx.plugin(plugin, { paths: { codex: fixture, agy: fixture }, timeoutMs: 1000, codexTransport: 'exec' })
  await fiber.await()
  assert.deepEqual(ctx.llm.listProviders().map(p => p.id), ['cli-codex', 'cli-agy'])
  for (const route of ctx.llm.listProviders()) {
    const list = await ctx.llm.listModels(route.id)
    assert(list.length)
    for (const row of list) await ctx.llm.resolveModelInfo(route.id, row.id)
  }

  const id = randomUUID()
  let handle = await ctx.agents.create({ sessionId: id, meta: { cwd: root },
    agentOptions: { provider: 'cli-codex', model: 'default' } })
  const send = (text, mode = 'followup') => handle.agent[mode](createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }))
  const events = () => handle.agent.session.readEvents()
  const last = async type => (await events()).findLast(e => e.type === type)?.data
  async function answer(prompt, expected) {
    send(prompt)
    await handle.agent.whenIdle()
    const reason = (await last('turn/end')).reason
    assert.equal(reason.kind, 'completed', JSON.stringify(reason))
    const { message } = await last('assistant/message')
    assert.equal(message.content.filter(b => b.type === 'text').map(b => b.text).join(''), expected)
    assert.equal(message.content.some(b => b.type === 'tool-call'), false)
    return message.source.replayState.response
  }
  const first = await answer('你好\n"--参数" & | %', '首轮 你好\n"--参数" & | %')
  assert.equal(first.permission, 'read-only')
  assert.equal((await last('assistant/message')).usage.inputTokens, 24)
  await handle.dispose()
  handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'cli-codex', model: 'default' } })
  const again = await answer('接着说', '续聊 接着说')
  assert.equal(again.cliId, first.cliId)
  assert.equal((await answer('working', '续聊 working')).cliId, first.cliId)
  handle.agent.model.select({ provider: 'cli-agy', model: 'default' })
  const a = await answer('A', '首轮 A')
  const b = await answer('B', '续聊 B')
  assert.equal(a.cliId, b.cliId)
  assert.equal((await answer('working', '续聊 working')).cliId, a.cliId)
  assert.notEqual(first.cliId, a.cliId)
  const pid = async () => {
    send('pid')
    await handle.agent.whenIdle()
    assert.equal((await last('turn/end')).reason.kind, 'completed')
    const { message } = await last('assistant/message')
    assert.equal(message.source.replayState.response.cliId, a.cliId)
    const value = Number(message.content.find(c => c.type === 'text').text)
    assert(value > 0)
    return value
  }
  const readPid = await pid()
  assert.equal(await pid(), readPid, 'Agy must reuse a compatible process')
  ctx.permissionPresets.set(handle.agent.session, 'workspace-write')
  assert.notEqual(await pid(), readPid, 'switching permissions requires a fresh process')
  handle.agent.model.select({ provider: 'cli-codex', model: 'default' })
  ctx.permissionPresets.set(handle.agent.session, 'workspace-write')
  const changed = await answer('权限', '续聊 权限')
  assert.equal(changed.permission, 'workspace-write')
  assert.equal(changed.cliId, first.cliId)

  const started = () => new Promise(resolve => {
    const off = ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.chunk?.type === 'reasoning-delta') { off(); resolve() }
    })
  })
  const ready = started()
  send('wait')
  await ready
  send('插话', 'steer')
  send('排队')
  await handle.agent.whenIdle()
  const texts = (await events()).filter(e => e.type === 'assistant/message').slice(-3)
    .map(e => e.data.message.content.at(-1).text)
  assert.deepEqual(texts, ['续聊 wait', '续聊 插话', '续聊 排队'])
  const stop = started()
  send('hang')
  await stop
  handle.agent.cancel({ kind: 'user' })
  await handle.agent.whenIdle()
  assert.equal((await last('turn/end')).reason.kind, 'aborted')
  const running = started()
  send('hang')
  await running
  ctx.permissionPresets.set(handle.agent.session, 'read-only')
  await handle.agent.whenIdle()
  assert.equal((await last('turn/end')).reason.kind, 'error')
  await handle.dispose()
  await fiber.dispose()
  assert.deepEqual(ctx.llm.listProviders(), [])
})
