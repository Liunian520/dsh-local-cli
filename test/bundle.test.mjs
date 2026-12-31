import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const id = 'dsh-local-cli'
const manifestURL = new URL('../package.json', import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(manifestURL, 'utf8'))
const packages = process.env.DSH_PACKAGES
const host = packages && join(packages, 'dsh-app-boot/lib/index.js')

test('原生插件包只声明一个入口，不执行桌面配置写入脚本', async () => {
  assert.equal(manifest.name, id)
  assert.equal(manifest.dsh.bundle.listedByDefault, true)
  assert.equal(import.meta.resolve(id), new URL('../index.mjs', import.meta.url).href)
  assert.equal((await import(id)).name, id)
  const patch = readFileSync(new URL(manifest.dsh.bundle.patch, manifestURL), 'utf8')
  assert.equal(patch.trim().replaceAll('\r', ''), "- insert:\n    - id: dsh-local-cli\n      name: 'dsh-local-cli'")
  assert.deepEqual(Object.keys(manifest.scripts).sort(), ['doctor', 'test', 'test:native'])
  assert(!manifest.files.includes('scripts/profile.mjs'))
  for (const file of manifest.files) assert(existsSync(join(root, file)), file)
})

test('插件管理器能解析中英文元数据、包信息和图标', () => {
  assert.equal(import.meta.resolve(id + '/package.json'), manifestURL.href)
  for (const lang of ['en', 'zh']) {
    const url = new URL(import.meta.resolve(id + '/locale/' + lang + '.json'))
    const { meta } = JSON.parse(readFileSync(url, 'utf8'))
    assert.match(meta.title, /DSH Local CLI/)
    assert.match(meta.description, /Codex.*Antigravity/)
  }
  const svg = readFileSync(new URL(import.meta.resolve(id + '/icon')), 'utf8')
  assert.match(svg, /<svg /)
  assert.doesNotMatch(svg, /<script|href=/i)
})

test('DSH 原生加载器读取 bundle 和插件展示信息', {
  skip: (!host || !existsSync(host)) && 'set DSH_PACKAGES to use the installed DSH runtime',
}, async () => {
  const boot = await import(pathToFileURL(host))
  const files = boot.bundlePatchPaths(root, manifest.dsh.bundle)
  const rows = boot.composeEntries([files.flatMap(file => boot.loadOverlayPatches('dsh', file))])
  assert.deepEqual(rows.map(row => [row.id, row.name]), [[id, id]])
  const meta = boot.readPluginMeta(id, manifestURL.href)
  assert.equal(meta.error, undefined)
  assert.match(meta.title.zh, /本机命令行/)
  assert.equal(meta.title.en, 'DSH Local CLI')
  assert(meta.icon)
})
