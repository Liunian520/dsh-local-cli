import { invocation } from './commands.mjs'
import { openPipe } from './runner.mjs'
import { translate } from './stream.mjs'

// In stream-json input mode each request ends at result, not at process exit.
// Read one turn without closing the underlying iterator or reading ahead.
async function* readTurn(pipe, resume, stop) {
  while (true) {
    const { done, value } = await pipe.lines.next()
    stop.throwIfAborted()
    if (done) return
    if (!value.startsWith('{')) continue
    let event
    try { event = JSON.parse(value) } catch {
      throw new Error('Agy 输出的 JSON 不完整，已停止本轮。')
    }
    const id = event.conversation_id || event.step_update?.conversation_id || event.result?.conversation_id
    if (resume && id && id !== resume) throw new Error('Agy 返回的会话与请求不一致。')
    yield event
    if (event.event === 'result') return
  }
}

// At most one idle process per plugin. There is no shared server or request
// multiplexing. Never replay a submitted prompt if the pipe fails.
export class AgySessions {
  constructor(idleMs) {
    this.idleMs = idleMs
  }

  drop(sessionId) {
    const old = this.idle
    if (!old || (sessionId !== undefined && old.sessionId !== sessionId)) return
    this.idle = undefined
    clearTimeout(old.timer)
    if (old.pipe.writable) old.pipe.input.end()
    const grace = setTimeout(old.pipe.abort, 2000)
    grace.unref()
    old.pipe.done.then(() => clearTimeout(grace))
  }

  async *stream(command, params, signal, timeoutMs) {
    const { provider, sessionId, cwd, permission, model, effort, resume } = params
    const identity = { provider, sessionId, cwd, permission }
    const key = JSON.stringify([sessionId, cwd, permission, model, effort])
    const { args, input } = invocation(params)
    const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    stop.throwIfAborted()
    let pipe, completed
    const old = this.idle
    if (resume && old?.key === key && old.cliId === resume && old.pipe.writable) {
      pipe = old.pipe
      clearTimeout(old.timer)
      this.idle = undefined
    } else {
      this.drop(sessionId)
      pipe = openPipe({ command, provider, args, cwd })
      pipe.done.then(() => {
        if (this.idle?.pipe === pipe) {
          clearTimeout(this.idle.timer)
          this.idle = undefined
        }
      })
    }
    stop.addEventListener('abort', pipe.abort, { once: true })
    try {
      pipe.input.write(input, 'utf8')
      for await (const chunk of translate(readTurn(pipe, resume, stop), identity, stop)) {
        stop.throwIfAborted()
        if (chunk.type === 'finish') completed = chunk.replayState.response.cliId
        yield chunk
      }
    } finally {
      stop.removeEventListener('abort', pipe.abort)
      if (completed && !stop.aborted && pipe.writable) {
        this.drop()
        const timer = setTimeout(() => this.drop(sessionId), this.idleMs)
        timer.unref()
        this.idle = { key, sessionId, cliId: completed, pipe, timer }
      } else {
        pipe.abort()
        await pipe.done
      }
    }
  }
}
