import { validId } from './commands.mjs'
import { diagnostic } from './runner.mjs'

function tokens(usage) {
  if (!usage || !Number.isSafeInteger(usage.input_tokens) || !Number.isSafeInteger(usage.output_tokens)) return
  const cache = usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? 0
  const written = usage.cache_creation_input_tokens ?? 0
  const input = usage.input_tokens - cache
  if (![input, cache, written, usage.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) return
  return { inputTokens: input, outputTokens: usage.output_tokens,
    ...(cache ? { cacheReadTokens: cache } : {}), ...(written ? { cacheWriteTokens: written } : {}) }
}

// A tool run belongs to its CLI. Only display the activity label. Returning a
// DSH tool-call block would ask the host to execute the tool a second time.
class Transcript {
  constructor(provider) {
    this.provider = provider
    this.id = undefined
    this.text = ''
    this.fragments = new Map()
    this.actions = new Set()
    this.complete = false
  }

  remember(id) {
    if (!id) return
    if (!validId(id) || (this.id && this.id !== id)) throw new Error('CLI 返回的会话标识无效或不一致。')
    this.id = id
  }

  *append(type, text) {
    if (typeof text !== 'string' || !text) return
    if (type === 'text') this.text += text
    yield { type, text }
  }

  *snapshot(key, type, text) {
    if (typeof text !== 'string') return
    const before = this.fragments.get(key) || ''
    if (before && !text.startsWith(before)) return
    this.fragments.set(key, text)
    yield* this.append(type, text.slice(before.length))
  }

  *action(id, name) {
    if (this.actions.has(id)) return
    this.actions.add(id)
    const label = typeof name === 'string' && /^[\w.-]{1,80}$/.test(name) ? name : 'tool'
    yield* this.append('reasoning', '调用工具 ' + label + '\n')
  }

  *codex(event) {
    switch (event.type) {
      case 'thread.started': this.remember(event.thread_id); break
      case 'error': this.error = event.message; break // May be followed by a successful reconnect.
      case 'turn.failed': throw new Error(event.error?.message || this.error || 'Codex 运行失败。')
      case 'turn.completed':
        this.complete = true
        this.usage = event.usage
        break
      case 'item.delta': {
        if (!event.text) break
        if (!event.reasoning && this.text && !this.fragments.has(event.id)) yield* this.append('text', '\n\n')
        this.fragments.set(event.id, (this.fragments.get(event.id) || '') + event.text)
        yield* this.append(event.reasoning ? 'reasoning' : 'text', event.text)
        break
      }
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = event.item
        if (!item) break
        if (item.type === 'agent_message' || item.type === 'reasoning') {
          const type = item.type === 'agent_message' ? 'text' : 'reasoning'
          if (type === 'text' && this.text && !this.fragments.has(item.id) && item.text) {
            yield* this.append('text', '\n\n')
          }
          yield* this.snapshot(item.id, type, item.text)
        } else if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call'].includes(item.type)) {
          yield* this.action(item.id, item.type)
        }
        break
      }
    }
  }

  *agy(event) {
    const step = event.step_update
    const result = event.result
    for (const id of [event.conversation_id, step?.conversation_id, result?.conversation_id]) {
      this.remember(id)
    }
    if (!this.text && event.event === 'init' && !this.initialized && !this.accepted) {
      this.initialized = true
      yield* this.append('reasoning', 'Agy · 会话已初始化\n')
    }
    if (event.event === 'step_update' && step) {
      if (!this.text && step.step_type === 'user_input' && !this.accepted) {
        this.accepted = true
        yield* this.append('reasoning', 'Agy · 已接收输入，等待回复\n')
      } else if (step.step_type === 'agent_response') {
        yield* this.append('text', step.text_delta)
      } else if (step.step_type === 'thinking' || step.step_type === 'reasoning') {
        yield* this.append('reasoning', step.text_delta)
      } else if (step.step_type && !['user_input', 'system_message', 'error'].includes(step.step_type)) {
        yield* this.action(step.step_index, step.step_type)
      }
    } else if (event.event === 'result' && result) {
      if (result.status !== 'SUCCESS') throw new Error(result.error?.message || result.error || 'Agy 运行失败。')
      this.complete = true
      this.usage = result.usage
      yield* this.fallback(result.response)
      // Headless Agy can return SUCCESS with only denied_actions. Never echo tool details.
      const denied = result.denied_actions
      if (!this.text.trim() && Array.isArray(denied) && denied.length) {
        const action = denied.some(item => item?.action === 'command') ? '命令执行' : '工具调用'
        throw new Error('Agy 拒绝了' + action + '，本轮没有正文。请检查会话权限和 Agy 的非交互权限规则。')
      }
    } else if (event.event === 'error') throw new Error(event.error?.message || event.error || 'Agy 运行失败。')
  }

  *fallback(text) {
    if (typeof text === 'string' && text.startsWith(this.text)) yield* this.append('text', text.slice(this.text.length))
  }

  *parse(line) {
    if (line && typeof line === 'object') {
      if (this.provider === 'cli-agy') return yield* this.agy(line)
      if (this.provider === 'cli-codex') return yield* this.codex(line)
    }
    let event
    try { event = JSON.parse(line) } catch {
      // Some builds print a startup banner on stdout.
      if (!line.startsWith('{')) return
      throw new Error('CLI 输出的 JSON 不完整，已停止本轮。')
    }
    if (!event || typeof event !== 'object') return
    if (this.provider === 'cli-codex') yield* this.codex(event)
    else if (this.provider === 'cli-agy') yield* this.agy(event)
    else throw new Error('未知的 CLI 平台。')
  }
}

export async function* translate(lines, identity, signal) {
  const t = new Transcript(identity.provider)
  let block, index = -1
  try {
    for await (const line of lines) {
      signal.throwIfAborted()
      for (const delta of t.parse(line)) {
        if (block?.type !== delta.type) {
          if (block) yield { type: 'block-end', index, block }
          block = { type: delta.type, text: '' }
          yield { type: 'block-start', index: ++index, blockType: block.type }
        }
        block.text += delta.text
        yield { type: delta.type + '-delta', index, text: delta.text }
      }
    }
    signal.throwIfAborted()
    if (!t.complete || !t.text.trim()) throw new Error(t.error || '未收到 CLI 的完整文本结果，请检查登录状态和模型。')
    if (!t.id) throw new Error('CLI 未返回会话 ID，无法确认续聊状态。')
    if (block) yield { type: 'block-end', index, block }
    const usage = tokens(t.usage)
    if (usage) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' },
      replayState: { response: { ...identity, cliId: t.id } } }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw new Error(identity.provider + ' · ' + diagnostic(error.message))
  }
}
