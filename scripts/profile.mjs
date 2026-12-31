import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'

const source = fileURLToPath(new URL('../', import.meta.url))
const files = ['index.mjs', 'lib/commands.mjs', 'lib/codex.mjs', 'lib/models.mjs', 'lib/runner.mjs', 'lib/stream.mjs', 'package.json']
const marker = /^# >>> dsh-local-cli\r?\n(?:# original-empty: ([ \t]*\[[ \t]*\][ \t]*(?:#[^\r\n]*)?)\r?\n)?- insert:\r?\n    - id: dsh-local-cli\r?\n      name: '\.\/dsh-local-cli\/[0-9a-f]{16}\/index\.mjs'\r?\n# <<< dsh-local-cli(\r?\n|$)/m
const emptyList = /^[ \t]*\[[ \t]*\][ \t]*(?:#[^\r\n]*)?$/m
const commentsOnly = text => text.split(/\r?\n/).every(line => /^[ \t]*(?:#.*)?$/.test(line))

async function installFiles(profile) {
  const entries = await Promise.all(files.map(async path => [path, await readFile(join(source, path))]))
  const hash = createHash('sha256')
  for (const [path, bytes] of entries) hash.update(path).update(bytes)
  const build = hash.digest('hex').slice(0, 16)
  const dest = join(profile, 'dsh-local-cli', build)
  await mkdir(join(dest, 'lib'), { recursive: true })
  for (const [path, bytes] of entries) {
    const target = join(dest, path)
    try { await writeFile(target, bytes, { flag: 'wx' }) }
    catch (error) {
      if (error.code !== 'EEXIST' || !(await readFile(target)).equals(bytes)) throw error
    }
  }
  const plugin = await import(pathToFileURL(join(dest, 'index.mjs')))
  if (plugin.name !== 'dsh-local-cli' || typeof plugin.apply !== 'function') throw new Error('插件载入检查失败。')
  return build
}

export async function updateProfile(action, profile) {
  if (!['install', 'uninstall'].includes(action)) throw new Error('请指定 install 或 uninstall。')
  const patch = join(profile, 'cordis.patch.yml')
  const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
  if (!Array.isArray(manifest.dsh?.profile?.bundles)) throw new Error('找不到 DSH 桌面配置。')
  const old = await readFile(patch, 'utf8')
  const eol = old.includes('\r\n') ? '\r\n' : '\n'
  const bom = old.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = old.slice(bom.length)
  const installed = marker.exec(body)
  const pristine = body.replace(marker, '')
  if (pristine.includes('dsh-local-cli') || manifest.dsh.profile.bundles.includes('dsh-local-cli')) {
    throw new Error('检测到手工配置或已安装的同名插件，未覆盖。')
  }
  // A fresh desktop profile is a commented YAML document ending with [].
  // Keep that exact line inside the managed comment, not as a second YAML root.
  let next = installed?.[1] && commentsOnly(pristine)
    ? body.replace(marker, () => installed[1] + installed[2])
    : pristine
  if (action === 'install') {
    const empty = !installed && commentsOnly(body.replace(emptyList, '')) && emptyList.exec(body)
    const firstEntry = body.split(/\r?\n/).find(line => !commentsOnly(line))
    if (!installed && !empty && firstEntry?.trimStart().startsWith('[')) {
      throw new Error('无法安全合并已有的行内数组，请先将桌面配置转换为 YAML 块列表。')
    }
    const build = await installFiles(profile)
    const original = installed?.[1] ?? empty?.[0]
    const block = ['# >>> dsh-local-cli', ...(original ? ['# original-empty: ' + original] : []),
      '- insert:', '    - id: dsh-local-cli',
      "      name: './dsh-local-cli/" + build + "/index.mjs'", '# <<< dsh-local-cli'].join(eol)
    if (installed) next = body.replace(marker, () => block + installed[2])
    else if (empty) next = body.replace(emptyList, () => block)
    else next = body + (body && !body.endsWith('\n') ? eol : '') + block + eol
  }
  const result = bom + next
  if (result === old) return
  const tmp = patch + '.' + randomUUID() + '.tmp'
  const backup = patch + '.bak-local-cli-' + Date.now() + '-' + randomUUID()
  await writeFile(tmp, result, { flag: 'wx', mode: 0o600 })
  try {
    if (old !== await readFile(patch, 'utf8')) throw new Error('配置已同时变更，请重试。')
    await writeFile(backup, old, { flag: 'wx', mode: 0o600 })
    await rename(tmp, patch)
    return backup
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const profile = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop')
  const backup = await updateProfile(process.argv[2], profile)
  console.log(backup ? '配置已更新。原配置备份在 ' + backup + '\n重启 DSH 桌面端后生效。' : '配置已经是目标状态。')
}
