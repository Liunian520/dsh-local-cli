import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Agy can buffer the output of run_command until DONE. Query only fresh
// shells under this CLI (or its Node entry) and their immediate children.
// No command lines, file paths, content, or system-wide process snapshots.
async function counters(pid, since, signal) {
  const root = process.env.SystemRoot
  if (!root || !Number.isSafeInteger(pid) || !Number.isSafeInteger(since)) return new Map()
  const ps = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = `
    $ErrorActionPreference = 'Stop'
    $env:PSModulePath = "$PSHOME\\Modules"
    function Read-Children($parentId, $filter) {
      Get-CimInstance -Query "SELECT ProcessId,CreationDate,WriteTransferCount FROM Win32_Process WHERE ParentProcessId=$parentId AND ($filter)"
    }
    function Write-Sample($p) {
      $start = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
      if ($start -ge ${since}) { "$($p.ProcessId) $start $($p.WriteTransferCount)" }
    }
    $roots = @(${pid})
    foreach ($cli in Read-Children ${pid} "Name='agy.exe'") { $roots += $cli.ProcessId }
    foreach ($rootId in $roots) {
      foreach ($shell in Read-Children $rootId "Name='powershell.exe' OR Name='pwsh.exe' OR Name='cmd.exe' OR Name='bash.exe' OR Name='sh.exe'") {
        if (([DateTimeOffset]$shell.CreationDate).ToUnixTimeMilliseconds() -lt ${since}) { continue }
        Write-Sample $shell
        foreach ($child in Read-Children $shell.ProcessId "Name <> 'conhost.exe'") { Write-Sample $child }
      }
    }`
  const { stdout } = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 5000, maxBuffer: 65536, signal, cwd: root,
    env: { SystemRoot: root, WINDIR: root, TEMP: process.env.TEMP, TMP: process.env.TMP },
  })
  const rows = new Map()
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\d+ \d+) (\d+)$/.exec(line)
    if (match) rows.set(match[1], BigInt(match[2]))
  }
  return rows
}

// Per turn. A live process or a new PID alone is not proof of progress.
export function watchAgyWrites(pid, timeoutMs, refresh) {
  const active = new Map()
  const interval = Math.min(60000, Math.floor(timeoutMs / 4))
  let timer, controller, previous
  function close() {
    clearTimeout(timer)
    controller?.abort()
    controller = previous = undefined
    active.clear()
  }
  function schedule(delay) {
    const request = controller
    timer = setTimeout(async () => {
      try {
        const rows = await counters(pid, Math.min(...active.values()), request.signal)
        if (request.signal.aborted) return
        if (previous) {
          for (const [key, value] of rows) {
            if (previous.has(key) && value > previous.get(key)) { refresh(); break }
          }
        }
        previous = rows
      } catch {
        // If process counters are unavailable, keep the normal stdio timeout.
        if (!request.signal.aborted) previous = undefined
      }
      if (!request.signal.aborted) schedule(interval)
    }, delay)
    timer.unref()
  }
  function observe(line) {
    if (!line.includes('step_update') || !line.includes('run_command')) return
    let event
    try { event = JSON.parse(line) } catch { return }
    const step = event.step_update
    if (event.event !== 'step_update' || step?.step_type !== 'tool' || step.tool_name !== 'run_command' ||
        !Number.isSafeInteger(step.step_index)) return
    if (step.state === 'ACTIVE') {
      if (active.has(step.step_index)) return
      active.set(step.step_index, Date.now() - 1500)
      if (controller) return
      controller = new AbortController()
      schedule(Math.min(interval, 15000))
    } else if (active.delete(step.step_index) && !active.size) close()
  }
  return { observe, close }
}
