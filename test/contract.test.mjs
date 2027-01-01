import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { invocation, environment, permission, workspace, providers } from '../lib/commands.mjs'
import { Catalog, agyModels, codexModels } from '../lib/models.mjs'
import { translate } from '../lib/stream.mjs'
import { runLines, diagnostic } from '../lib/runner.mjs'
import { promptOf, continuation } from '../index.mjs'
import { codexRpc } from '../lib/codex.mjs'
import { AgySessions } from '../lib/agy.mjs'

const cwd = process.cwd()
const prompt = '--model fake " | & %PATH%\r\n第二行 😀'
const opt = { cwd, prompt, permission: 'read-only', model: 'default' }
const fixture = fileURLToPath(new URL('./fixture-cli.mjs', import.meta.url))
const cmd = { file: process.execPath, prefix: [fixture] }
const requests = (provider, rows) => Array.fromAsync(translate(rows.map(v => JSON.stringify(v)),
  { provider }, new AbortController().signal))

test('每种 CLI 均以标准输入传递原始提示，参数包含指定会话和权限', () => {
  for (const provider of Object.keys(providers)) {
    for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) {
      const { args, input } = invocation({ ...opt, provider, permission: mode, resume: 'abc123' })
      assert(!args.includes(prompt))
      assert(args.includes('abc123'))
      assert(!args.some(a => a.includes('dangerously')))
      if (provider === 'cli-agy') {
        assert.equal(JSON.parse(input).message.content, prompt)
        assert.equal(args.includes('--sandbox'), mode !== 'danger-full-access')
        if (mode === 'read-only') {
          const settings = JSON.parse(args[args.indexOf('--settings') + 1])
          assert(settings.permissions.deny.includes('write_file(*)'))
          assert(settings.permissions.deny.includes('command(*)'))
        }
      } else {
        assert.equal(input, prompt)
        assert(args.indexOf('--sandbox') < args.indexOf('resume'))
        assert.equal(args[args.indexOf('--sandbox') + 1], mode)
        assert(args.includes('approval_policy="never"'))
      }
    }
    for (const override of [{ model: '-x' }, { effort: '-a' }, { resume: '--last' }, { permission: 'other' }]) {
      assert.throws(() => invocation({ provider, ...opt, ...override }))
    }
  }
})

test('拒绝未绑定目录、相对路径、文件和卷根目录', () => {
  for (const path of [undefined, '..', fixture, process.platform === 'win32' ? 'C:\\' : '/']) {
    assert.throws(() => workspace(path))
  }
  assert.ok(workspace(cwd))
})

test('过滤宿主敏感变量和其他平台的配置路径', () => {
  const env = environment('cli-codex', { PATH: 'ok', CODEX_HOME: 'codex', AGY_HOME: 'agy',
    DSH_API_KEY: 'private', OPENAI_API_KEY: 'private', GEMINI_API_KEY: 'private', NODE_OPTIONS: 'private',
    ELECTRON_RUN_AS_NODE: '1', CODEX_THREAD_ID: 'private', DSH_SESSION_ID: 'private' })
  assert.deepEqual(env, { PATH: 'ok', CODEX_HOME: 'codex', NO_COLOR: '1' })
  assert(!diagnostic('Authorization: Bearer private, api_key=private').includes('private'))
})

test('自定义、自动审核和完全权限按有效预设保守映射', () => {
  const map = (name, sandbox, approval) => permission({ current: () => name, resolve: () => ({ sandbox, approval }) }, {})
  assert.equal(map('custom'), 'read-only')
  assert.equal(map('auto', 'danger-full-access', 'ask'), 'workspace-write')
  assert.equal(map('user-defined', 'danger-full-access', 'never'), 'danger-full-access')
  assert.equal(map('user-defined', 'unknown', 'never'), 'read-only')
})

test('过滤历史、系统和上下文消息，阻止非所有者的输入', () => {
  const u = (id, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text: id }] })
  const m = [u('old'), u('a'), u('b'), u('private', 'runtime-context')]
  const events = m.slice(1).map(data => ({ type: 'user/message', data }))
  assert.equal(promptOf(events, m), 'a\n\nb')
  assert.throws(() => promptOf([], m))
  m[2].source.principal = 'delegated'
  assert.throws(() => promptOf(events, m))
})

test('续聊 ID 按平台、工作区和会话隔离，允许从只读升至工作区可写', () => {
  const owner = { provider: 'cli-codex', cwd, sessionId: 'a', permission: 'workspace-write' }
  const messages = [{ role: 'assistant', source: { provider: 'cli-codex',
    replayState: { response: { ...owner, cliId: 'test-42' } } } }]
  assert.equal(continuation(messages, owner), 'test-42')
  for (const key of Object.keys(owner)) assert.equal(continuation(messages, { ...owner, [key]: 'other' }), undefined)
  assert.equal(continuation(messages, { ...owner, permission: 'read-only' }), undefined)
  messages[0].source.replayState.response.permission = 'read-only'
  assert.equal(continuation(messages, owner), 'test-42')
  assert.equal(continuation(messages, { ...owner, permission: 'danger-full-access' }), undefined)
})

test('发现模型时排除隐藏项，按 Agy 实际模型 ID 解析推理档位', () => {
  const rows = codexModels({ models: [
    { slug: 'a', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }], default_reasoning_level: 'low' },
    { slug: 'hidden', visibility: 'hide' },
  ] })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].reasoning.defaultEffort, 'low')
  const catalog = new Catalog('cli-agy', cmd, new AbortController().signal)
  catalog.set(agyModels(['Fetching available models...', 'test-xyz-high\tTest (High)', 'test-xyz-medium\tTest (Medium)',
    'model\tSingle', 'abc-low\tABC (Low)']))
  assert.equal(catalog.entries.size, 4)
  assert.deepEqual(catalog.selection('test-xyz', 'high'), { model: 'test-xyz-high' })
  assert.deepEqual(catalog.selection('test-xyz'), { model: 'test-xyz-medium' })
  assert.throws(() => catalog.selection('test-xyz', 'max'))
})

test('Agy 仅显示模型输出，工具参数和用户输入不会回显', async () => {
  const chunks = await requests('cli-agy', [
    { event: 'init', conversation_id: 'a1' },
    { event: 'step_update', step_update: { step_type: 'user_input', text_delta: 'private' } },
    { event: 'step_update', step_update: { step_type: 'run_command', step_index: 2, text_delta: 'private' } },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '答' } },
    { event: 'result', result: { status: 'SUCCESS', response: '答案', usage: { input_tokens: 9, output_tokens: 1, cache_read_tokens: 4 } } },
  ])
  assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), '答案')
  assert(!JSON.stringify(chunks).includes('private'))
  assert.equal(chunks.find(c => c.type === 'usage').usage.inputTokens, 5)
})

test('Agy 返回成功但空白且有拒绝记录时，只提示权限问题', async () => {
  const empty = denied_actions => requests('cli-agy', [
    { event: 'result', result: { conversation_id: 'a1', status: 'SUCCESS', response: ' ', denied_actions } },
  ])
  await assert.rejects(empty([{ action: 'command', display_name: 'private-command' }]), error => {
    assert.match(error.message, /命令.*权限/)
    assert.doesNotMatch(error.message, /private|登录|模型/)
    return true
  })
  await assert.rejects(empty([{ action: 'private-tool' }]), error => {
    assert.match(error.message, /工具.*权限/)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
  await assert.rejects(empty([]), /完整文本/)
})

test('Agy 有工具被拒绝但给出有效回复时，保留流式正文和最终补全', async () => {
  for (const response of ['', '已有答复']) {
    const chunks = await requests('cli-agy', [
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '已有' } },
      { event: 'result', result: { conversation_id: 'a1', status: 'SUCCESS', response,
        denied_actions: [{ action: 'command', display_name: 'private-command' }] } },
    ])
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), response || '已有')
    assert.equal(chunks.at(-1).type, 'finish')
    assert(!JSON.stringify(chunks).includes('private'))
  }
})

test('Agy 在首段前显示真实的初始化和输入进度，每种状态仅一次', async () => {
  const init = { event: 'init', conversation_id: 'test-id' }
  const input = { event: 'step_update', step_update: { step_type: 'user_input', text_delta: 'private' } }
  const chunks = await requests('cli-agy', [init, init, input, input,
    { event: 'result', result: { status: 'SUCCESS', response: '正文' } }])
  const status = chunks.filter(c => c.type === 'reasoning-delta')
  assert.equal(status.length, 2)
  assert(status.every(c => c.text.startsWith('Agy · ') && !c.text.includes('private')))
  assert(chunks.indexOf(status[1]) < chunks.findIndex(c => c.type === 'text-delta'))
  assert.equal(chunks.find(c => c.type === 'text-delta').text, '正文')
})

const agyRequest = { ...opt, provider: 'cli-agy', sessionId: 's1', prompt: 'pid' }
async function round(pool, options = {}, signal = new AbortController().signal, timeout = 4000) {
  const frames = await Array.fromAsync(pool.stream(cmd, { ...agyRequest, ...options }, signal, timeout))
  const text = frames.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  return { text, id: frames.at(-1).replayState.response.cliId }
}

test('Agy 仅复用匹配的会话、线程、目录、模型、推理档位和权限', async t => {
  const pool = new AgySessions(5000)
  t.after(() => pool.drop())
  const first = await round(pool)
  let options = { resume: first.id }
  let last = await round(pool, options)
  assert.deepEqual(last, first)
  for (const change of [{ model: 'test' }, { effort: 'low' }, { sessionId: 's2' },
    { cwd: join(cwd, 'test') }, { permission: 'workspace-write' }, { resume: 'other' }]) {
    options = { ...options, ...change }
    const next = await round(pool, options)
    assert.notEqual(next.text, last.text)
    assert.equal(next.id, options.resume)
    last = next
  }
})

test('Agy 空闲后退出，再次调用用旧线程启动新进程', { timeout: 6000 }, async t => {
  const pool = new AgySessions(60)
  t.after(() => pool.drop())
  const first = await round(pool)
  const ended = pool.idle.pipe.done
  assert.equal(await ended, 0)
  assert.equal(pool.idle, undefined)
  const next = await round(pool, { resume: first.id })
  assert.notEqual(next.text, first.text)
  assert.equal(next.id, first.id)
})

test('Agy 断流、线程不匹配、超时和取消均不得留下可复用进程', { timeout: 9000 }, async t => {
  const pool = new AgySessions(5000)
  t.after(() => pool.drop())
  for (const [prompt, error] of [['broken', /完整文本/], ['wrong-id', /不一致/], ['hang', /timeout/i]]) {
    const { id } = await round(pool)
    await assert.rejects(round(pool, { prompt, resume: id }, undefined, 500), error)
    assert.equal(pool.idle, undefined)
  }
  const { id } = await round(pool)
  const controller = new AbortController()
  const turn = pool.stream(cmd, { ...agyRequest, resume: id, prompt: 'hang' }, controller.signal, 4000)
  await turn.next()
  controller.abort(new Error('cancel pending turn'))
  await assert.rejects(Array.fromAsync(turn), /cancel pending turn/)
  assert.equal(pool.idle, undefined)
})

test('CLI 失败、截断、空结果和不一致的会话均不得提交成功记录', async () => {
  await assert.rejects(requests('cli-agy', [{ event: 'result', result: { status: 'ERROR', error: 'blocked' } }]), /blocked/)
  await assert.rejects(requests('cli-codex', [{ type: 'thread.started', thread_id: 'abc' }]), /完整文本/)
  await assert.rejects(requests('cli-codex', [{ type: 'turn.failed', error: { message: 'failed' } }]), /failed/)
})

test('Codex 本地协议复用线程，拒绝额外授权，增量与最终消息去重', async () => {
  const sent = []
  const rpc = codexRpc({ ...opt, resume: 'q1', permission: 'workspace-write' })
  rpc.start({ write: line => sent.push(JSON.parse(line)), end: () => sent.push('end') })
  const receive = obj => rpc.receive(JSON.stringify(obj))
  receive({ id: 1, result: {} })
  assert.equal(sent.at(-1).method, 'thread/resume')
  assert.equal(sent.at(-1).params.threadId, 'q1')
  const start = receive({ id: 2, result: { thread: { id: 'q1' }, sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'never' } })
  assert.equal(sent.at(-1).params.input[0].text, prompt)
  assert.equal(sent.at(-1).params.sandboxPolicy.type, 'workspaceWrite')
  receive({ id: 3, result: { turn: { id: 't1' } } })
  receive({ id: 99, method: 'item/fileChange/requestApproval' })
  assert.equal(sent.at(-1).result.decision, 'decline')
  const frame = (method, params) => receive({ method, params: { threadId: 'q1', turnId: 't1', ...params } })
  const delta = text => frame('item/agentMessage/delta', { itemId: 'item', delta: text })
  assert.equal(frame('item/agentMessage/delta', { threadId: 'other', delta: 'wrong' }), undefined)
  const events = [start, delta('逐'), delta('段'), frame('item/completed', {
    item: { type: 'agentMessage', id: 'item', text: '逐段' },
  }), frame('turn/completed', { turn: { id: 't1', status: 'completed' } })]
  const chunks = await Array.fromAsync(translate(events, { provider: 'cli-codex' }, new AbortController().signal))
  assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['逐', '段'])
  assert.equal(sent.at(-1), 'end')
})

test('Codex 沙箱或线程不匹配时在发出用户消息前终止', () => {
  for (const [threadId, type] of [['q1', 'dangerFullAccess'], ['other', 'readOnly']]) {
    const sent = []
    const rpc = codexRpc({ ...opt, resume: 'q1' })
    rpc.start({ write: line => sent.push(JSON.parse(line)) })
    rpc.receive(JSON.stringify({ id: 1, result: {} }))
    assert.throws(() => rpc.receive(JSON.stringify({ id: 2,
      result: { thread: { id: threadId }, sandbox: { type }, approvalPolicy: 'never' } })))
    assert(!sent.some(e => e.method === 'turn/start'))
  }
})

function pacedChild(source, options = {}) {
  return runLines({ command: { file: process.execPath, prefix: ['--input-type=module', '-e'] },
    provider: 'cli-codex', cwd, args: ["import { setTimeout as delay } from 'node:timers/promises';" + source],
    timeoutMs: 900, ...options })
}

test('Codex 后台 RPC 事件即使不显示在 DSH 中也延长本轮', async () => {
  let calls = 0
  const rpc = { start(input) { input.end() }, receive(line) { calls++; if (line === 'done') return line } }
  const lines = pacedChild(`
    for (let n = 0; n < 7; n++) {
      await delay(220)
      console.log(JSON.stringify({ method: 'item/commandExecution/outputDelta' }))
    }
    console.log('done')`, { rpc })
  assert.deepEqual(await Array.fromAsync(lines), ['done'])
  assert.equal(calls, 8)
})

test('未换行的 stdout 和只有 stderr 的输出都能重置无活动计时', async () => {
  const lines = pacedChild(`
    for (const stream of [process.stdout, process.stderr]) {
      for (let i = 0; i < 5; i++) {
        await delay(240)
        stream.write('x')
      }
    }`)
  assert.deepEqual(await Array.fromAsync(lines), ['xxxxx'])
})

test('最后一次输出后持续静默才超时，外部停止无须等待', async () => {
  const work = pacedChild("await delay(450); console.log('last'); await delay(20000)")
  assert.equal((await work.next()).value, 'last')
  const last = performance.now()
  await assert.rejects(work.next(), e => e.name === 'TimeoutError' && /无活动/.test(e.message))
  assert(performance.now() - last >= 800)
  const controller = new AbortController()
  const ongoing = pacedChild("setInterval(() => console.log('working'), 100)", { signal: controller.signal })
  await ongoing.next()
  controller.abort(new Error('manual stop'))
  await assert.rejects(Array.fromAsync(ongoing), /manual stop/)
})

test('Agy 复用进程后按本轮独立计时，后台工具活动有效', async t => {
  const pool = new AgySessions(5000)
  t.after(() => pool.drop())
  const first = await round(pool, {}, undefined, 900)
  const next = await round(pool, { prompt: 'working', resume: first.id }, undefined, 900)
  assert.equal(next.text, '续聊 working')
  assert.equal((await round(pool, { resume: first.id })).text, first.text)
})

test('Windows Agy 仅为活动命令持续增加的写入量续时，静默命令仍超时', {
  skip: process.platform !== 'win32', timeout: 35000,
}, async () => {
  // The host gets no command output until DONE, as with Agy run_command.
  const child = (write, done = false) => pacedChild(
    "import { spawn } from 'node:child_process'; import { once } from 'node:events';" +
    "const event = state => console.log(JSON.stringify({event:'step_update',step_update:" +
    "{step_type:'tool',step_index:1,tool_name:'run_command',state}})); event('ACTIVE');" +
    "const ps = spawn(process.env.SystemRoot + '/System32/WindowsPowerShell/v1.0/powershell.exe'," +
    "['-NoProfile','-NonInteractive','-Command'," +
    JSON.stringify(write ? '1..19 | ForEach-Object { Start-Sleep -Seconds 1; Write-Output $_ }' :
      'Start-Sleep -Seconds 25') + "], {windowsHide:true}); ps.stdout.resume();" +
    (done ? "await delay(300); event('DONE');" : '') +
    "const [code] = await once(ps,'close'); if (code) process.exit(1); event('DONE');",
    { provider: 'cli-agy', timeoutMs: 14000 })
  const timedOut = e => e.name === 'TimeoutError' && /无活动/.test(e.message)
  const [rows] = await Promise.all([
    Array.fromAsync(child(true)),
    assert.rejects(Array.fromAsync(child(false)), timedOut),
    assert.rejects(Array.fromAsync(child(true, true)), timedOut),
  ])
  assert.deepEqual(rows.map(row => JSON.parse(row).step_update.state), ['ACTIVE', 'DONE'])
})

test('活跃进程不会延长其他进程的静默时间或目录检查的总时限', async () => {
  const output = "for (let i = 0; i < 9; i++) { await delay(200); console.log('data') }"
  const [active] = await Promise.all([
    Array.fromAsync(pacedChild(output)),
    assert.rejects(Array.fromAsync(pacedChild('await delay(10000)')),
      e => e.name === 'TimeoutError' && e.message.includes('无活动')),
    assert.rejects(Array.fromAsync(pacedChild(output, { fixedTimeout: true })),
      e => e.name === 'TimeoutError' && e.message.includes('检查超时')),
  ])
  assert.equal(active.length, 9)
})

test('进程超时、启动失败和非零退出均可回收，诊断隐藏密钥', { timeout: 6000 }, async () => {
  const run = (input, command = cmd) => Array.fromAsync(runLines({ command, provider: 'cli-codex', cwd,
    args: ['exec', '--json', '--sandbox'], input, timeoutMs: 500 }))
  await assert.rejects(run('hang'), /timeout/i)
  await assert.rejects(run('exit'), error => error.message.includes('9') && !error.message.includes('fixture-secret'))
  await assert.rejects(run('none', { file: join(cwd, 'nonexistent-cli'), prefix: [] }), /ENOENT/)
})
