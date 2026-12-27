import os from 'os'
import { execFile } from 'child_process'
import { readFile } from 'node:fs/promises'
import type { MemoryPressure } from '@tapflowio/protocol'

// Both reads run every 5 s on the agent's event loop, which also carries every video frame and touch move.
// They were `spawnSync` and held that loop for 4 ms in a built agent and ~200 ms under `pnpm dev`, which showed
// as a hitch in a drag every 5 s: contributing/agent-event-loop-blocking.md. Asynchronous, and by absolute path,
// which is where most of the dev-only cost was. A read that fails or times out is no reading.
const SPAWN_TIMEOUT_MS = 1_000

/** How often each agent sends `agent:resources`. Each sample starts two processes on macOS (`vm_stat`, `sysctl`) and
 *  reads two files on Linux, and this is the largest always-on cost an agent has: contributing/periodic-work.md. */
export const RESOURCE_REPORT_INTERVAL_MS = 5_000
const VM_STAT = '/usr/bin/vm_stat'
const SYSCTL = '/usr/sbin/sysctl'
const MEMINFO = '/proc/meminfo'
const PSI_MEMORY = '/proc/pressure/memory'

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (err, stdout) => resolve(err ? null : stdout))
  })
}

const PRESSURE_LEVELS: Record<string, MemoryPressure> = { '1': 'normal', '2': 'warn', '4': 'critical' }

export interface ResourceTools {
  vmStat?: string
  sysctl?: string
  meminfo?: string
  psi?: string
  /** Reads a file for the Linux paths; injectable so a test can hand over a fixed answer. */
  readText?: (file: string) => Promise<string | null>
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return null
  }
}

/** The kB value of `key` in `/proc/meminfo`, or null. */
function meminfoKb(text: string | null, key: string): number | null {
  if (!text) return null
  const m = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'))
  return m ? Number(m[1]) : null
}

/** How little is left, for a host that does not report pressure itself. */
function pressureFromFree(free: number, total: number): MemoryPressure {
  if (total <= 0) return 'normal'
  const ratio = free / total
  if (ratio < 0.05) return 'critical'
  if (ratio < 0.1) return 'warn'
  return 'normal'
}

/** `tools` points the reads somewhere else, for tests. */
export function createResourceSampler(tools: ResourceTools = {}) {
  const vmStat = tools.vmStat ?? VM_STAT
  const sysctl = tools.sysctl ?? SYSCTL
  const meminfo = tools.meminfo ?? MEMINFO
  const psi = tools.psi ?? PSI_MEMORY
  const read = tools.readText ?? readText
  let lastCpuTimes: { idle: number; total: number } | null = null

  function getCpuPercent(): number {
    let idle = 0, total = 0
    for (const cpu of os.cpus()) {
      const t = cpu.times
      idle += t.idle
      total += t.user + t.nice + t.sys + t.idle + t.irq
    }
    if (!lastCpuTimes) {
      lastCpuTimes = { idle, total }
      return 0
    }
    const idleDiff = idle - lastCpuTimes.idle
    const totalDiff = total - lastCpuTimes.total
    lastCpuTimes = { idle, total }
    if (totalDiff === 0) return 0
    return Math.min(100, Math.round((1 - idleDiff / totalDiff) * 1000) / 10)
  }

  // macOS: active + wired + compressed pages only. Linux: what `MemAvailable` says can still be handed out,
  // which counts reclaimable cache — `os.freemem()` reads a host with a page cache as nearly full. Elsewhere
  // (and on any failure) `os.freemem()`.
  async function getMemoryUsage(): Promise<{ memUsedMB: number; memTotalMB: number }> {
    const platform = os.platform()
    // Windows has neither `vm_stat` nor `/proc`: spawning the Mac's tool here would start a process
    // that fails, every five seconds.
    if (platform === 'win32') {
      const memTotalMB = Math.round(os.totalmem() / 1024 / 1024)
      return { memUsedMB: Math.round((os.totalmem() - os.freemem()) / 1024 / 1024), memTotalMB }
    }
    if (platform === 'linux') {
      const info = await read(meminfo)
      const total = meminfoKb(info, 'MemTotal')
      const available = meminfoKb(info, 'MemAvailable') ?? meminfoKb(info, 'MemFree')
      if (total !== null && available !== null) {
        return { memUsedMB: Math.round((total - available) / 1024), memTotalMB: Math.round(total / 1024) }
      }
    }
    const memTotalMB = Math.round(os.totalmem() / 1024 / 1024)
    const stdout = await run(vmStat, [])
    try {
      if (!stdout) throw new Error('vm_stat failed')
      const lines = stdout.split('\n')
      const pageSize = parseInt(lines[0]?.match(/page size of (\d+)/)?.[1] ?? '16384')
      const get = (key: string) => {
        const m = lines.find((l) => l.startsWith(key))?.match(/:\s*(\d+)/)
        return parseInt(m?.[1] ?? '0')
      }
      const pages = get('Pages active') + get('Pages wired down') + get('Pages occupied by compressor')
      return { memUsedMB: Math.round(pages * pageSize / 1024 / 1024), memTotalMB }
    } catch {
      return { memUsedMB: Math.round((os.totalmem() - os.freemem()) / 1024 / 1024), memTotalMB }
    }
  }

  // macOS asks the kernel, which is the only one that knows when compressing has stopped keeping up. Linux
  // reports the same kind of fact through PSI — the share of the last ten seconds in which tasks were stalled
  // on memory, `full` meaning every task was. A host without PSI (or Windows, which has neither) is judged by
  // how little memory is left.
  async function getMemoryPressure(): Promise<MemoryPressure | undefined> {
    const platform = os.platform()
    if (platform === 'darwin') {
      const stdout = await run(sysctl, ['-n', 'kern.memorystatus_vm_pressure_level'])
      if (stdout === null) return undefined
      return PRESSURE_LEVELS[stdout.trim()]
    }
    if (platform === 'linux') {
      const text = await read(psi)
      if (text) {
        const some = Number(text.match(/^some avg10=([\d.]+)/m)?.[1] ?? 0)
        const full = Number(text.match(/^full avg10=([\d.]+)/m)?.[1] ?? 0)
        if (full >= 5) return 'critical'
        if (some >= 10) return 'warn'
        return 'normal'
      }
      const info = await read(meminfo)
      const total = meminfoKb(info, 'MemTotal')
      const available = meminfoKb(info, 'MemAvailable')
      if (total === null || available === null) return undefined
      return pressureFromFree(available * 1024, total * 1024)
    }
    if (platform === 'win32') return pressureFromFree(os.freemem(), os.totalmem())
    return undefined
  }

  return { getCpuPercent, getMemoryUsage, getMemoryPressure }
}
