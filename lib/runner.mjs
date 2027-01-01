import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { environment } from './commands.mjs'
import { watchAgyWrites } from './agy-progress.mjs'

const windows = process.platform === 'win32'

export function diagnostic(input) {
  return stripVTControlCharacters(String(input))
    .replace(/(bearer\s+)[^\s"',}]+/gi, '$1***')
    .replace(/((?:key|token|password|secret|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1***')
    .replace(/\b(sk-|AIza|ghp_)[\w.-]{8,}/g, '***')
    .replace(/(https?:\/\/)[^/\s]+@/gi, '$1***@')
    .replace(/\s+/g, ' ').slice(0, 800).trim()
}

function terminate(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (windows) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, shell: false, stdio: 'ignore', timeout: 4000,
    })
    const fallback = () => { if (child.exitCode === null) child.kill() }
    killer.once('error', fallback)
    killer.once('close', code => { if (code !== 0) fallback() })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}

// One decoder per process. Agy can consume several requests on the same pipes.
export function openPipe({ command, provider, args, cwd }) {
  const child = spawn(command.file, [...command.prefix, ...args], {
    cwd, env: environment(provider), shell: false, windowsHide: true,
    detached: !windows, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let spawnError, stderr = '', stopping = false, idleTimer, progress
  const done = new Promise(resolve => {
    child.once('error', error => { spawnError = error })
    child.once('close', resolve)
  })
  const abort = () => {
    progress?.close()
    if (!stopping) terminate(child)
    stopping = true
  }
  // Attach only for the current request, even on a reused Agy pipe. Refresh
  // before framing/filtering so hidden tool progress and partial lines count.
  function watch(signal, timeoutMs, fixedTimeout = false) {
    const timeout = new AbortController()
    const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    const timer = setTimeout(() => {
      idleTimer = undefined
      const duration = timeoutMs % 60000 === 0 ? timeoutMs / 60000 + ' 分钟' : timeoutMs / 1000 + ' 秒'
      const message = fixedTimeout ? 'CLI 检查超时。' : 'CLI 连续 ' + duration + ' 无活动，本轮已超时。'
      timeout.abort(new DOMException(message, 'TimeoutError'))
    }, timeoutMs)
    timer.unref()
    if (!fixedTimeout) idleTimer = timer
    if (windows && provider === 'cli-agy' && !fixedTimeout && timeoutMs >= 10000) {
      progress = watchAgyWrites(child.pid, timeoutMs, () => idleTimer?.refresh())
    }
    stop.addEventListener('abort', abort, { once: true })
    if (stop.aborted) abort()
    return {
      stop,
      dispose() {
        progress?.close()
        progress = undefined
        clearTimeout(timer)
        idleTimer = undefined
        stop.removeEventListener('abort', abort)
      },
    }
  }
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', data => {
    idleTimer?.refresh()
    stderr = (stderr + data).slice(-4096)
  })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') spawnError = error })
  child.stdout.setEncoding('utf8')
  async function* read() {
    let pending = ''
    for await (const chunk of child.stdout) {
      idleTimer?.refresh()
      pending += chunk
      let offset = 0, nl
      while ((nl = pending.indexOf('\n', offset)) !== -1) {
        const line = pending.slice(offset, nl).trim()
        if (line) {
          progress?.observe(line)
          yield line
        }
        offset = nl + 1
      }
      pending = pending.slice(offset)
      if (pending.length > 8 * 1024 * 1024) throw new Error('CLI 输出单行超过 8 MiB，已终止。')
    }
    if (pending.trim()) yield pending.trim()
    const code = await done
    if (spawnError) throw spawnError
    if (code !== 0) throw new Error(provider + ' 退出码 ' + code + '。' + diagnostic(stderr))
  }
  return {
    input: child.stdin, lines: read(), done, abort, watch,
    get writable() {
      return !stopping && !spawnError && child.exitCode === null && child.signalCode === null &&
        child.stdin.writable && !child.stdout.readableEnded
    },
  }
}

export async function* runLines({ command, provider, args, input = '', rpc, cwd, signal, timeoutMs, fixedTimeout }) {
  signal?.throwIfAborted()
  const pipe = openPipe({ command, provider, args, cwd })
  const { stop, dispose } = pipe.watch(signal, timeoutMs, fixedTimeout)
  try {
    stop.throwIfAborted()
    if (rpc) rpc.start(pipe.input)
    else pipe.input.end(input, 'utf8')
    for await (const line of pipe.lines) {
      stop.throwIfAborted()
      const frame = rpc ? rpc.receive(line) : line
      if (frame) yield frame
    }
    stop.throwIfAborted()
  } catch (error) {
    stop.throwIfAborted()
    throw error
  } finally {
    dispose()
    pipe.abort()
    await pipe.done
  }
}
