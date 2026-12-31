import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { environment } from './commands.mjs'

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

// Line framing uses the stream's UTF-8 decoder, including when a Chinese
// character straddles two OS reads. Drain stderr concurrently to avoid stalls.
export async function* runLines({ command, provider, args, input = '', rpc, cwd, signal, timeoutMs }) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean))
  stop.throwIfAborted()
  const child = spawn(command.file, [...command.prefix, ...args], {
    cwd, env: environment(provider), shell: false, windowsHide: true,
    detached: !windows, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let spawnError, stderr = '', pending = '', closed = false
  const done = new Promise(resolve => {
    child.once('error', error => { spawnError = error })
    child.once('close', code => { closed = true; resolve(code) })
  })
  const abort = () => terminate(child)
  stop.addEventListener('abort', abort, { once: true })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096) })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') spawnError = error })
  child.stdout.setEncoding('utf8')
  try {
    if (rpc) rpc.start(child.stdin)
    else child.stdin.end(input, 'utf8')
    for await (const chunk of child.stdout) {
      stop.throwIfAborted()
      pending += chunk
      let offset = 0, nl
      while ((nl = pending.indexOf('\n', offset)) !== -1) {
        const line = pending.slice(offset, nl).trim()
        if (line) {
          const frame = rpc ? rpc.receive(line) : line
          if (frame) yield frame
        }
        offset = nl + 1
      }
      pending = pending.slice(offset)
      if (pending.length > 8 * 1024 * 1024) throw new Error('CLI 输出单行超过 8 MiB，已终止。')
    }
    if (pending.trim()) {
      const frame = rpc ? rpc.receive(pending.trim()) : pending.trim()
      if (frame) yield frame
    }
    const code = await done
    stop.throwIfAborted()
    if (spawnError) throw spawnError
    if (code !== 0) throw new Error(provider + ' 退出码 ' + code + '。' + diagnostic(stderr))
  } finally {
    stop.removeEventListener('abort', abort)
    if (!closed && !stop.aborted) terminate(child)
    await done
  }
}
