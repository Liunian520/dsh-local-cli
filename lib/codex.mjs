import { validId } from './commands.mjs'

// The local app-server speaks line-delimited JSON-RPC on the child pipes.
// A process serves one turn. Only the CLI's durable thread id survives.
export function codexRpc({ cwd, permission, model, effort, resume, prompt }) {
  const policies = {
    'read-only': { type: 'readOnly', networkAccess: false },
    'workspace-write': { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false,
      excludeTmpdirEnvVar: true, excludeSlashTmp: true },
    'danger-full-access': { type: 'dangerFullAccess' },
  }
  const sandboxPolicy = policies[permission]
  if (!sandboxPolicy?.type) throw new Error('Codex 权限档无效。')
  const common = { cwd, approvalPolicy: 'never', ...(model === 'default' ? {} : { model }) }
  let stdin, threadId, turnId, usage, complete = false
  const send = data => stdin.write(JSON.stringify(data) + '\n')
  return {
    start(pipe) {
      stdin = pipe
      send({ method: 'initialize', id: 1, params: { clientInfo: { name: 'dsh_local_cli', version: '1.1.3' } } })
    },
    receive(line) {
      if (complete) return
      const { id, method, params: p, result, error } = JSON.parse(line)
      if (method && id != null) {
        if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
          send({ id, result: { decision: 'decline' } })
        } else {
          send({ id, error: { code: -32601, message: 'Interactive requests are unavailable' } })
        }
        return
      }
      if (error) throw new Error(error.message || 'Codex 本地接口请求失败。')
      if (id === 1) {
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: resume ? 'thread/resume' : 'thread/start', params: {
          ...common, sandbox: permission, ...(resume ? { threadId: resume, excludeTurns: true } : {}),
        } })
        return
      }
      if (id === 2) {
        threadId = result?.thread?.id
        if (!validId(threadId) || (resume && threadId !== resume)) throw new Error('Codex 返回了不匹配的线程。')
        if (result.approvalPolicy !== 'never' || result.sandbox?.type !== sandboxPolicy.type) {
          throw new Error('Codex 未确认请求的沙箱和审批设置，已停止。')
        }
        send({ id: 3, method: 'turn/start', params: { ...common, threadId, sandboxPolicy,
          ...(effort ? { effort } : {}), input: [{ type: 'text', text: prompt, text_elements: [] }] } })
        return { type: 'thread.started', thread_id: threadId }
      }
      if (id === 3) { turnId = result?.turn?.id; return }
      if (!threadId || p?.threadId !== threadId || (turnId && p.turnId && p.turnId !== turnId)) return
      switch (method) {
        case 'turn/started':
          turnId = p.turn.id
          break
        case 'item/agentMessage/delta':
          return { type: 'item.delta', id: p.itemId, text: p.delta }
        case 'item/reasoning/summaryTextDelta':
          return { type: 'item.delta', id: p.itemId, text: p.delta, reasoning: true }
        case 'item/started':
        case 'item/completed': {
          const item = p.item
          if (item.type === 'agentMessage' && method === 'item/completed') {
            return { type: 'item.completed', item: { id: item.id, type: 'agent_message', text: item.text } }
          }
          const tool = { commandExecution: 'command_execution', fileChange: 'file_change',
            mcpToolCall: 'mcp_tool_call', webSearch: 'web_search', collabAgentToolCall: 'collab_tool_call' }[item.type]
          if (tool) return { type: 'item.started', item: { id: item.id, type: tool } }
          break
        }
        case 'thread/tokenUsage/updated': {
          const last = p.tokenUsage?.last
          if (last) usage = { input_tokens: last.inputTokens, output_tokens: last.outputTokens,
            cached_input_tokens: last.cachedInputTokens }
          break
        }
        case 'error':
          if (!p.willRetry) throw new Error(p.error?.message || 'Codex 运行失败。')
          break
        case 'turn/completed':
          if (turnId && p.turn.id !== turnId) return
          complete = true
          stdin.end()
          if (p.turn.status !== 'completed') throw new Error(p.turn.error?.message || 'Codex 未能完成本轮。')
          return { type: 'turn.completed', usage }
      }
    },
  }
}
