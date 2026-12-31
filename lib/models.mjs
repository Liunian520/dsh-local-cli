import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { providers, validModel } from './commands.mjs'
import { runLines } from './runner.mjs'

const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
function reasoning(values, preferred) {
  const ids = [...new Set(values)].filter(id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id))
  if (!ids.length) return {}
  const efforts = ids.map(id => ({ id, name: id[0].toUpperCase() + id.slice(1) }))
  return { reasoning: { efforts, ...(ids.includes(preferred) ? { defaultEffort: preferred } : {}) } }
}

export function codexModels(cache) {
  const entries = new Map()
  for (const row of cache.models ?? []) {
    if (!validModel(row.slug) || row.slug === 'default' || (row.visibility && row.visibility !== 'list')) continue
    const efforts = (row.supported_reasoning_levels || []).map(value => value?.effort ?? value)
    entries.set(row.slug, {
      id: row.slug, name: row.display_name || row.slug,
      ...reasoning(efforts, row.default_reasoning_level),
      ...(Number.isSafeInteger(row.context_window) && row.context_window > 0
        ? { context: { contextWindow: row.context_window } } : {}),
    })
  }
  return [...entries.values()]
}

// Some Agy catalogs encode the effort in the actual model id. Group only
// sibling variants and pass the advertised full id back to Agy at execution.
export function agyModels(lines) {
  const families = new Map(), data = new Map()
  for (const line of lines) {
    const match = stripVTControlCharacters(line).trim().match(/^(\S+)\s+(.+)$/)
    if (!match) continue
    const [, id, name] = match
    if (!validModel(id) || (!id.includes('-') && !line.includes('\t')) || id === 'default') continue
    data.set(id, { id, name })
    const variant = id.match(/^(.+)-(none|low|medium|high|xhigh|max)$/)
    if (!variant) continue
    const [, base, level] = variant
    if (!families.has(base)) families.set(base, new Map())
    families.get(base).set(level, id)
  }
  const out = new Map()
  for (const row of data.values()) {
    const base = row.id.slice(0, row.id.lastIndexOf('-'))
    const variants = families.get(base)
    if (!variants || variants.size < 2 || data.has(base) || ![...variants.values()].includes(row.id)) {
      out.set(row.id, row)
      continue
    }
    if (out.has(base)) continue
    const efforts = levels.filter(level => variants.has(level))
    out.set(base, {
      id: base, name: row.name.replace(/\s*\((none|low|medium|high|xhigh|max)\)$/i, ''),
      ...reasoning(efforts, variants.has('medium') ? 'medium' : efforts[0]), variants,
    })
  }
  return [...out.values()]
}

export class Catalog {
  constructor(provider, command, signal, notify = () => {}) {
    this.provider = provider
    this.command = command
    this.signal = signal
    this.notify = notify
    this.expires = 0
    this.entries = new Map()
    this.set([])
  }

  set(rows) {
    const entries = new Map()
    for (const row of [{ id: 'default', name: providers[this.provider] + ' · 默认模型' }, ...rows]) {
      entries.set(row.id, { ...row, provider: this.provider, inputModalities: ['text'],
        badge: { text: 'CLI', tone: 'info' } })
    }
    this.entries = entries
  }

  async discover() {
    if (this.provider === 'cli-codex') {
      const root = process.env.CODEX_HOME || join(homedir(), '.codex')
      return codexModels(JSON.parse(await readFile(join(root, 'models_cache.json'), 'utf8')))
    }
    if (this.provider === 'cli-agy') {
      const lines = runLines({ command: this.command, provider: this.provider, cwd: homedir(),
        args: ['models'], timeoutMs: 25000, fixedTimeout: true, signal: this.signal })
      return agyModels(await Array.fromAsync(lines))
    }
    throw new Error('未知的 CLI 平台。')
  }

  refresh() {
    if (this.pending) return this.pending
    this.pending = this.discover().then(rows => {
      if (this.signal.aborted || !rows.length) throw new Error('没有可用的模型目录')
      const before = JSON.stringify(this.list())
      this.set(rows)
      this.expires = Date.now() + 10 * 60_000
      this.failure = undefined
      if (before !== JSON.stringify(this.list())) this.notify(this.provider)
    }).catch(error => {
      this.failure = error.message
      this.expires = Date.now() + 60_000
    }).finally(() => { this.pending = undefined })
    return this.pending
  }

  async models() {
    if (Date.now() >= this.expires) {
      const loading = this.refresh()
      // Don't block the entire native picker on Agy authentication/network.
      if (this.provider !== 'cli-agy') await loading
    }
    return this.list()
  }

  list() {
    return [...this.entries.values()].map(({ variants, ...entry }) => entry)
  }

  selection(id, effort) {
    const row = this.entries.get(id)
    if (!row) throw new Error('模型目录中没有 ' + id + '，请重新选择模型或使用 CLI 默认模型。')
    if (effort && !row.reasoning?.efforts.some(item => item.id === effort)) {
      throw new Error('该模型不支持所选的推理档位。')
    }
    if (row.variants) return { model: row.variants.get(effort ?? row.reasoning.defaultEffort) }
    return { model: id, effort }
  }
}
