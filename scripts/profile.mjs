import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'

const source = fileURLToPath(new URL('../', import.meta.url))
const files = ['index.mjs', 'lib/commands.mjs', 'lib/codex.mjs', 'lib/models.mjs', 'lib/runner.mjs', 'lib/stream.mjs', 'package.json']
const marker = /^# >>> dsh-local-cli\r?\n- insert:\r?\n    - id: dsh-local-cli\r?\n      name: '\.\/dsh-local-cli\/[0-9a-f]{16}\/index\.mjs'\r?\n# <<< dsh-local-cli(?:\r?\n|$)/m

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
  const pristine = old.replace(marker, '')
  if (pristine.includes('dsh-local-cli') || manifest.dsh.profile.bundles.includes('dsh-local-cli')) {
    throw new Error('检测到手工配置或已安装的同名插件，未覆盖。')
  }
  let result = pristine
  if (action === 'install') {
    const build = await installFiles(profile)
    const block = ['# >>> dsh-local-cli', '- insert:', '    - id: dsh-local-cli',
      "      name: './dsh-local-cli/" + build + "/index.mjs'", '# <<< dsh-local-cli', ''].join(eol)
    if (marker.test(old)) result = old.replace(marker, block)
    else {
      if (/^\s*\[\s*\]\s*$/m.test(pristine)) throw new Error('桌面配置使用空数组格式，请使用本地插件包安装。')
      result = pristine + (pristine && !pristine.endsWith('\n') ? eol : '') + block
    }
  }
  if (result === old) return
  const tmp = patch + '.' + randomUUID() + '.tmp'
  const backup = patch + '.bak-local-cli-' + Date.now()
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
