import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { invocation, environment, permission, workspace, providers } from '../lib/commands.mjs'
import { Catalog, agyModels, codexModels } from '../lib/models.mjs'
import { translate } from '../lib/stream.mjs'
import { runLines, diagnostic } from '../lib/runner.mjs'
import { promptOf, continuation } from '../index.mjs'
import { updateProfile } from '../scripts/profile.mjs'
import { codexRpc } from '../lib/codex.mjs'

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

test('进程超时、启动失败和非零退出均可回收，诊断隐藏密钥', { timeout: 6000 }, async () => {
  const run = (input, command = cmd) => Array.fromAsync(runLines({ command, provider: 'cli-codex', cwd,
    args: ['exec', '--json', '--sandbox'], input, timeoutMs: 500 }))
  await assert.rejects(run('hang'), /timeout/i)
  await assert.rejects(run('exit'), error => error.message.includes('9') && !error.message.includes('fixture-secret'))
  await assert.rejects(run('none', { file: join(cwd, 'nonexistent-cli'), prefix: [] }), /ENOENT/)
})

test('桌面安装只添加独立注册项，可重复安装、备份并恢复原配置', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'DSH profile-'))
  try {
    const manifest = JSON.stringify({ dsh: { profile: { bundles: ['original'] } } })
    const original = '# 原有配置\r\n- id: permission\r\n  config: {}\r\n'
    const patch = join(profile, 'cordis.patch.yml')
    await writeFile(join(profile, 'package.json'), manifest)
    await writeFile(patch, original)
    const backup = await updateProfile('install', profile)
    assert.equal(await readFile(backup, 'utf8'), original)
    assert.equal(await updateProfile('install', profile), undefined)
    assert.match(await readFile(patch, 'utf8'), /- id: dsh-local-cli/)
    await updateProfile('uninstall', profile)
    assert.equal(await readFile(patch, 'utf8'), original)
    assert.equal(await readFile(join(profile, 'package.json'), 'utf8'), manifest)
  } finally { await rm(profile, { recursive: true, force: true }) }
})

test('首次安装替换顶层空数组，重装不重复，卸载逐字节恢复注释、换行和 BOM', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'DSH clean-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const patch = join(profile, 'cordis.patch.yml')
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
  for (const original of ['# Desktop profile\n# Keep this comment\n[]\n', '[]', '\uFEFF[]\r\n',
    '# Header\r\n\r\n[ ]  # Initial list\r\n# Footer\r\n']) {
    await writeFile(patch, original)
    const backup = await updateProfile('install', profile)
    assert.equal(await readFile(backup, 'utf8'), original)
    const installed = await readFile(patch, 'utf8')
    assert.equal(installed.match(/- id: dsh-local-cli/g)?.length, 1)
    assert.doesNotMatch(installed, /^\s*\[ *\]/m)
    assert.equal(await updateProfile('install', profile), undefined)
    await updateProfile('uninstall', profile)
    assert.equal(await readFile(patch, 'utf8'), original)
  }
})

test('安装后新增插件时，卸载保留新条目，不还原冲突的空数组', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'DSH changed-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const patch = join(profile, 'cordis.patch.yml')
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
  await writeFile(patch, '# Profile\n[]\n')
  await updateProfile('install', profile)
  const installed = await readFile(patch, 'utf8')
  const added = '- id: another\n  config:\n    entries: []\n'
  await writeFile(patch, installed + added)
  assert.equal(await updateProfile('install', profile), undefined)
  await updateProfile('uninstall', profile)
  assert.equal(await readFile(patch, 'utf8'), '# Profile\n' + added)
})

test('更新旧版注册块，保留其他插件的嵌套列表，拒绝改写非空行内根列表', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'DSH upgrade-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const patch = join(profile, 'cordis.patch.yml')
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
  const other = '# Plugins\n- id: existing\n  config:\n    entries:\n      []\n'
  const legacy = "# >>> dsh-local-cli\n- insert:\n    - id: dsh-local-cli\n      name: './dsh-local-cli/0000000000000000/index.mjs'\n# <<< dsh-local-cli\n"
  await writeFile(patch, other + legacy)
  await updateProfile('install', profile)
  const result = await readFile(patch, 'utf8')
  assert.ok(result.startsWith(other))
  assert.equal(result.match(/- id: dsh-local-cli/g)?.length, 1)
  assert.ok(!result.includes('0000000000000000'))
  await updateProfile('uninstall', profile)
  assert.equal(await readFile(patch, 'utf8'), other)
  const inline = '# User configuration\n[{id: existing}]\n'
  await writeFile(patch, inline)
  await assert.rejects(updateProfile('install', profile), /行内数组/)
  assert.equal(await readFile(patch, 'utf8'), inline)
})
