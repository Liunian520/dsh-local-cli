import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, parse, resolve } from 'node:path'

export const providers = {
  'cli-codex': 'Codex CLI',
  'cli-agy': 'Antigravity CLI (Agy)',
}
const windows = process.platform === 'win32'
const user = homedir()
const local = process.env.LOCALAPPDATA || join(user, 'AppData', 'Local')
const roaming = process.env.APPDATA || join(user, 'AppData', 'Roaming')

export function workspace(path) {
  if (!path || !isAbsolute(path) || (windows && /^[/\\]{2}/.test(path))) {
    throw new Error('请在 DSH 中选择本机工作区目录后再调用 CLI。')
  }
  const target = realpathSync(path)
  if (!statSync(target).isDirectory() || target === parse(target).root ||
      (windows && /^[/\\]{2}/.test(target))) throw new Error('无法使用根目录、网络路径或文件作为 CLI 工作区。')
  return target
}

function desktopCodex() {
  const bin = join(local, 'OpenAI', 'Codex', 'bin')
  try {
    return readdirSync(bin, { withFileTypes: true }).filter(e => e.isDirectory())
      .map(e => join(bin, e.name, 'codex.exe')).filter(canRun)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  } catch { return [] }
}

function canRun(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch { return false }
}

// Execute only a resolved binary or a known npm Node entry point. Never run a
// .cmd/.ps1 shim through a shell or search the conversation directory.
export function executable(provider, override) {
  if (!Object.hasOwn(providers, provider)) throw new Error('未知的 CLI 平台。')
  const name = provider.slice(4)
  const dirs = (process.env.PATH || '').split(delimiter)
    .map(p => p.trim().replace(/^"|"$/g, '')).filter(p => isAbsolute(p) && resolve(p) !== process.cwd())
  dirs.push(join(user, '.local', 'bin'))
  const paths = dirs.map(dir => join(dir, windows ? name + '.exe' : name))
  if (windows) {
    const npm = join(roaming, 'npm', 'node_modules')
    if (name === 'agy') paths.push(join(local, 'agy', 'bin', 'agy.exe'))
    if (name === 'codex') paths.push(...desktopCodex(), join(npm, '@openai', 'codex', 'bin', 'codex.js'))
  }
  const path = override ?? paths.find(canRun)
  if (!path || !isAbsolute(path) || !canRun(path)) {
    throw new Error('找不到 ' + name + '，请检查安装路径或配置 paths.' + name + '。')
  }
  if (/\.[cm]?js$/i.test(path)) {
    const node = dirs.map(dir => join(dir, windows ? 'node.exe' : 'node')).find(canRun)
    if (!node) throw new Error('运行 npm 版 CLI 需要独立安装 Node.js。')
    return { file: node, prefix: [path] }
  }
  if (windows && !/\.exe$/i.test(path)) throw new Error('Windows 下请指定 .exe 或 npm 的 .js 入口。')
  return { file: path, prefix: [] }
}

// Inherit OS essentials and CLI-owned configuration locations, not arbitrary
// DSH secrets, Electron flags, Node injection settings or parent thread ids.
export function environment(provider, parent = process.env) {
  const keys = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE',
    'LOCALAPPDATA', 'APPDATA', 'ALLUSERSPROFILE', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'PROGRAMW6432', 'COMMONPROGRAMFILES', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'PSMODULEPATH',
    'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
    ...({
      'cli-codex': ['CODEX_HOME'],
      'cli-agy': ['AGY_HOME', 'GEMINI_CLI_HOME'],
    }[provider] ?? []),
  ])
  const env = { NO_COLOR: '1' }
  for (const [key, value] of Object.entries(parent)) {
    if (keys.has(key.toUpperCase()) && value !== undefined) env[key] = value
  }
  return env
}

export const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(id)
export const validModel = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+@[\]-]{0,199}$/.test(id)

export function permission(presets, session) {
  const preset = presets.current(session)
  if (preset === 'custom') return 'read-only'
  const { sandbox, approval } = presets.resolve(preset)
  if (sandbox === 'danger-full-access' && approval === 'never') return sandbox
  // Agy and Codex cannot surface DSH interactive approval prompts here.
  if (sandbox === 'workspace-write' || (sandbox === 'danger-full-access' && approval === 'ask')) {
    return 'workspace-write'
  }
  return 'read-only'
}

export function invocation({ provider, cwd, permission, model, effort, resume, prompt }) {
  if (!validModel(model) || (effort != null && !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) ||
      (resume != null && !validId(resume))) throw new Error('CLI 模型、推理档位或会话 ID 不合法。')
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(permission)) {
    throw new Error('无法确定当前会话权限。')
  }
  const read = permission === 'read-only'
  const full = permission === 'danger-full-access'
  const selection = [
    ...(model === 'default' ? [] : ['--model', model]),
    ...(effort ? ['--effort', effort] : []),
  ]
  if (provider === 'cli-codex') {
    // exec resume accepts the parent sandbox/cwd options BEFORE the subcommand.
    const args = ['exec', '-C', cwd, '--sandbox', permission, '-c', 'approval_policy="never"',
      ...(full ? [] : ['-c', 'mcp_servers={}']),
      ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check',
      ...selection, ...(resume ? [resume] : []), '-']
    return { args, input: prompt }
  }
  const common = ['--output-format', 'stream-json', '--disable-slash-commands', ...selection]
  if (provider === 'cli-agy') {
    const args = ['--no-server', '--input-format', 'stream-json', ...common, '--mode', read ? 'plan' : 'accept-edits',
      ...(resume ? ['--conversation', resume] : [])]
    if (!full) {
      const deny = ['mcp(*)', 'execute_url(*)']
      if (read) deny.push('write_file(*)', 'command(*)')
      args.push('--sandbox', '--settings', JSON.stringify({
        allowNonWorkspaceAccess: false, permissions: { allow: [], deny },
      }))
    }
    return { args, input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' }
  }
  throw new Error('未知的 CLI 平台。')
}
