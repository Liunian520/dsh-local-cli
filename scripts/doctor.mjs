import { homedir } from 'node:os'
import { executable, invocation, providers } from '../lib/commands.mjs'
import { runLines } from '../lib/runner.mjs'
import { Catalog } from '../lib/models.mjs'

async function check(provider) {
  try {
    const command = executable(provider)
    const cwd = homedir()
    const probe = args => Array.fromAsync(runLines({ provider, command, cwd, args, timeoutMs: 15000, fixedTimeout: true }))
    const version = (await probe(['--version'])).at(-1)
    const options = invocation({ provider, cwd, permission: 'read-only', model: 'default', prompt: '' })
    await probe([...options.args, '--help'])
    const catalog = new Catalog(provider, command, AbortSignal.timeout(30000))
    await catalog.refresh()
    console.log('\n' + providers[provider] + '  ' + version)
    console.log('  ' + [command.file, ...command.prefix].join(' '))
    for (const model of catalog.list()) {
      const levels = model.reasoning?.efforts.map(level => level.id).join('/') ?? ''
      console.log('  ' + model.name + (levels ? '  ' + levels : ''))
    }
    if (catalog.failure) console.warn('  目录暂不可用，仍可选 CLI 默认模型。' + catalog.failure)
  } catch (error) {
    console.error(providers[provider] + '  ' + error.message)
    process.exitCode = 1
  }
}

await Promise.all(Object.keys(providers).map(check))
