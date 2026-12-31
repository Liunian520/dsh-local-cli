import { stdin, stdout, argv } from 'node:process'
import { randomUUID } from 'node:crypto'
import { text } from 'node:stream/consumers'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const args = argv.slice(2)
const option = key => args.includes(key) ? args[args.indexOf(key) + 1] : null
if (args[0] === 'models') {
  console.log('gemini-test-high\tGemini Test (High)\ngemini-test-low\tGemini Test (Low)')
  process.exit(0)
}
const codex = args[0] === 'exec'
const agy = args.includes('--input-format')
assert(!process.env.DSH_TEST_SECRET)
const resume = codex ? args.includes('resume') && args.at(-2) : option('--conversation')
const id = resume || randomUUID()
const emit = data => stdout.write(JSON.stringify(data) + '\n')
async function toolWork(event) {
  for (let n = 0; n < 6; n++) {
    await delay(250)
    emit(event)
  }
}
if (agy) {
  let first = true
  emit({ event: 'init', conversation_id: id })
  for await (const line of createInterface({ input: stdin })) {
    const prompt = JSON.parse(line).message.content
    assert(!args.includes(prompt))
    emit({ event: 'step_update', step_update: { step_type: 'user_input', conversation_id: id } })
    if (prompt === 'hang') await delay(30000)
    if (prompt === 'working') {
      await toolWork({ event: 'step_update', step_update: { step_type: 'run_command', step_index: 1 } })
    }
    const response = prompt === 'pid' ? String(process.pid) : (!first || resume ? '续聊 ' : '首轮 ') + prompt
    first = false
    emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: response } })
    if (prompt === 'broken') process.exit(0)
    emit({ event: 'result', result: { conversation_id: prompt === 'wrong-id' ? randomUUID() : id, status: 'SUCCESS', response } })
  }
  process.exit(0)
}
const input = await text(stdin)
const prompt = input
assert(!args.includes(prompt))
const response = (resume ? '续聊 ' : '首轮 ') + prompt
if (prompt === 'exit') {
  process.stderr.write('token=fixture-secret')
  process.exit(9)
}
if (prompt === 'broken') {
  console.log('{"type":"thread.started","thread_id":"early-id"}')
  process.exit(0)
}
if (codex) {
  assert(args.includes('--json'))
  assert(args.includes('--sandbox'))
  emit({ type: 'thread.started', thread_id: id })
  emit({ type: 'item.started', item: { id: 'run', type: 'command_execution' } })
  if (prompt === 'hang') await delay(30000)
  if (prompt === 'wait') await delay(180)
  if (prompt === 'working') await toolWork({ type: 'item.updated', item: { id: 'run', type: 'command_execution' } })
  const message = Buffer.from(JSON.stringify({ type: 'item.completed', item: {
    id: 'a', type: 'agent_message', text: response,
  } }))
  const split = message.indexOf('轮') + 1
  stdout.write(message.subarray(0, split))
  await delay(8)
  stdout.write(message.subarray(split))
  stdout.write('\r\n')
  emit({ type: 'turn.completed', usage: { input_tokens: 31, cached_input_tokens: 7, output_tokens: 6 } })
} else throw new Error('Unexpected fixture protocol')
