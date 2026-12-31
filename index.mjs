import { executable, invocation, permission, providers, validId, workspace } from './lib/commands.mjs'
import { Catalog } from './lib/models.mjs'
import { runLines } from './lib/runner.mjs'
import { translate } from './lib/stream.mjs'
import { addAbortListener } from 'node:events'
import { codexRpc } from './lib/codex.mjs'
import { AgySessions } from './lib/agy.mjs'

export const name = 'dsh-local-cli'
export const inject = ['llm', 'agents', 'sessions', 'permissionPresets']

const retryPolicy = Object.freeze({
  mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]),
  initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0,
})

function textOf(message) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

// The built-in first-prompt title plugin makes a second, auxiliary LLM call.
// Generate a local label, never run a CLI for metadata or compaction.
function* title(messages) {
  let text = 'CLI 会话'
  try {
    const input = textOf(messages.at(-1))
    const source = JSON.parse(input.slice(input.indexOf('[')))[0]?.text
    if (source) text = [...source.replace(/\s+/g, ' ').trim()].slice(0, 24).join('') || text
  } catch { /* Unknown title request format. */ }
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

export function promptOf(events, messages) {
  // Only project real human messages committed in THIS step. In particular,
  // don't forward DSH system prompts, runtime-context or tool outputs.
  const current = events.filter(e => e.type === 'user/message').map(e => e.data)
  const ids = new Set(current.filter(m => m.source.kind === 'user').map(m => m.id))
  let inputs = messages.filter(m => m.role === 'user' && m.source?.kind === 'user' && ids.has(m.id))
  if (!inputs.length && current.some(m => m.source.kind === 'retry')) {
    const last = messages.findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (last) inputs = [last]
  }
  if (inputs.some(m => m.source.principal !== undefined)) throw new Error('本机 CLI 只接受工作区所有者的输入。')
  const prompt = inputs.map(textOf).join('\n\n')
  if (!prompt.trim()) throw new Error('此 CLI 只接受普通会话中用户发送的文本。')
  return prompt
}

export function continuation(messages, identity) {
  const last = messages.findLast(m => m.role === 'assistant' && m.source?.provider === identity.provider)
  const state = last?.source.replayState?.response
  if (!state || !validId(state.cliId) || state.provider !== identity.provider ||
      state.sessionId !== identity.sessionId || state.cwd !== identity.cwd) return
  // Reissue the sandbox/tool list on every launch. A read-only thread can
  // gain workspace writes without losing context. Never revive a broader
  // thread after a downgrade, or carry a thread across a full-access change.
  if (state.permission === identity.permission ||
      (state.permission === 'read-only' && identity.permission === 'workspace-write')) return state.cliId
}

class LocalAdapter {
  constructor(bridge, catalog) {
    this.bridge = bridge
    this.catalog = catalog
  }

  providerInfo(id) { return { id, name: providers[id] } }
  providerRetryPolicy() { return retryPolicy }
  imageRequestPricing() { return undefined }
  imageRequestTarget(provider, model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }
  listModels() { return this.catalog.models() }

  async resolveModel(provider, id, signal) {
    const models = await this.listModels()
    signal?.throwIfAborted()
    return models.find(item => item.id === id) ?? { provider, id, name: id, inputModalities: ['text'] }
  }

  async prepareCall(provider, id, signal) {
    return { model: await this.resolveModel(provider, id, signal), stream: request => this.stream(request) }
  }

  async *stream(options) {
    const { provider, model, sessionId, messages, purpose } = options
    const { ctx, active, launched, lifetime, timeoutMs } = this.bridge
    if (purpose === 'session-title') return yield* title(messages)
    if (purpose !== undefined || !sessionId || provider !== this.catalog.provider) {
      throw new Error('本机 CLI 不处理后台模型请求。')
    }
    const agent = ctx.agents.currentInitiator()
    const session = ctx.sessions.get(sessionId)
    if (!session || agent?.session !== session || agent.id !== sessionId ||
        (session.header.origin && session.header.origin !== 'rewind') || session.header.delegationDepth > 0) {
      throw new Error('请在普通顶层会话中选择本机 CLI。')
    }
    const boundary = ctx.agents.turnBoundaryOf(session)
    const seq = boundary.lastStepStartSeq
    const previous = launched.get(session)
    // A host middleware may retry even with maxRetries=0. Never spawn twice
    // for a single step, and preserve the original actionable diagnostic.
    if (previous?.seq === seq && previous?.failure) throw new Error(previous.failure)
    if (boundary.lastStepBoundary?.kind !== 'start' || seq == null || previous?.seq === seq || active.has(sessionId)) {
      throw new Error('没有可执行的新会话步骤，已阻止重复调用。')
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([options.signal, controller.signal, lifetime.signal].filter(Boolean))
    active.set(sessionId, controller)
    try {
      const events = await session.readEvents(seq)
      const prompt = promptOf(events, messages)
      // An early selection from a restored session may race "agy models".
      if (!this.catalog.entries.has(model) && this.catalog.pending) {
        const stop = Promise.withResolvers()
        const listener = addAbortListener(signal, () => stop.resolve())
        try { await Promise.race([this.catalog.pending, stop.promise]) }
        finally { listener[Symbol.dispose]() }
      }
      signal.throwIfAborted()
      const selection = this.catalog.selection(model, options.reasoningEffort)
      const cwd = workspace(session.header.cwd)
      const mode = permission(ctx.permissionPresets, session)
      const identity = { provider, sessionId, cwd, permission: mode }
      const resume = continuation(messages, identity)
      const params = { ...identity, ...selection, resume, prompt }
      if (provider === 'cli-agy' && this.bridge.agy.idleMs) {
        launched.set(session, { seq })
        return yield* this.bridge.agy.stream(this.catalog.command, params, signal, timeoutMs)
      }
      const request = provider === 'cli-codex' && this.bridge.codexTransport === 'app-server'
        ? { args: ['app-server', '--stdio', ...(mode === 'danger-full-access' ? [] : ['-c', 'mcp_servers={}'])],
            rpc: codexRpc(params) }
        : invocation(params)
      launched.set(session, { seq })
      const lines = runLines({ ...request, provider, command: this.catalog.command, cwd, signal, timeoutMs })
      yield* translate(lines, identity, signal)
    } catch (error) {
      if (launched.get(session)?.seq === seq && !options.signal?.aborted) {
        launched.set(session, { seq, failure: error.message })
      }
      throw error
    } finally {
      active.delete(sessionId)
    }
  }
}

export function apply(ctx, config = {}) {
  const lifetime = new AbortController()
  const active = new Map()
  const timeoutMs = config.timeoutMs ?? 30 * 60_000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 2_147_483_647) {
    throw new Error('timeoutMs 必须是 1000 到 2147483647 之间的整数。')
  }
  const codexTransport = config.codexTransport ?? 'app-server'
  if (!['app-server', 'exec'].includes(codexTransport)) throw new Error('请为 codexTransport 指定 app-server 或 exec。')
  const agyIdleMs = config.agyIdleMs ?? 60000
  if (!Number.isInteger(agyIdleMs) || agyIdleMs < 0 || agyIdleMs > 2_147_483_647) {
    throw new Error('agyIdleMs 必须是 0 到 2147483647 之间的整数。')
  }
  const agy = new AgySessions(agyIdleMs)
  const bridge = { ctx, lifetime, active, launched: new WeakMap(), timeoutMs, codexTransport, agy }
  ctx.effect(() => () => {
    lifetime.abort(new Error('本机 CLI 插件已卸载。'))
    agy.drop()
  })
  ctx.on('agent/disposed', ({ agent }) => {
    agy.drop(agent.id)
    active.get(agent.id)?.abort(new Error('会话已关闭。'))
  }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'model/selection') agy.drop(session.id)
    if (['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)) {
      agy.drop(session.id)
      active.get(session.id)?.abort(new Error('权限设置已更改，CLI 已停止。请重新发送。'))
    }
  }, { global: true })
  for (const provider of Object.keys(providers)) {
    let command
    try { command = executable(provider, config.paths?.[provider.slice(4)]) }
    catch (error) { ctx.logger.warn(error.message); continue }
    const catalog = new Catalog(provider, command, lifetime.signal, id => ctx.emit('llm/models-updated', id))
    ctx.llm.registerAdapter([provider], new LocalAdapter(bridge, catalog))
  }
}
