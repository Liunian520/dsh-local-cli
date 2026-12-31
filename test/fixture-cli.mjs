import { stdin, stdout, argv } from 'node:process'
import { randomUUID } from 'node:crypto'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const args = argv.slice(2)
const option = key => args.includes(key) ? args[args.indexOf(key) + 1] : null
if (args[0] === 'models') {
  console.log('gemini-test-high\tGemini Test (High)\ngemini-test-low\tGemini Test (Low)')
  process.exit(0)
}
const input = await text(stdin)
const codex = args[0] === 'exec'
const agy = args.includes('--input-format')
const prompt = agy ? JSON.parse(input).message.content : input
assert(!args.includes(prompt))
assert(!process.env.DSH_TEST_SECRET)
const resume = codex ? args.includes('resume') && args.at(-2) : option('--conversation')
const id = resume || randomUUID()
const response = (resume ? '续聊 ' : '首轮 ') + prompt
const emit = data => stdout.write(JSON.stringify(data) + '\n')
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
  const message = Buffer.from(JSON.stringify({ type: 'item.completed', item: {
    id: 'a', type: 'agent_message', text: response,
  } }))
  const split = message.indexOf('轮') + 1
  stdout.write(message.subarray(0, split))
  await delay(8)
  stdout.write(message.subarray(split))
  stdout.write('\r\n')
  emit({ type: 'turn.completed', usage: { input_tokens: 31, cached_input_tokens: 7, output_tokens: 6 } })
} else if (agy) {
  emit({ event: 'init', conversation_id: id })
  emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: response } })
  emit({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response } })
} else throw new Error('Unexpected fixture protocol')
