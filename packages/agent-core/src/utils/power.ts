import { spawn } from 'child_process'
import type { ChildProcess } from 'child_process'
import { createLogger } from '../logger.js'

const logger = createLogger('power')

export interface SleepBlocker {
  /** Start holding the power assertion (idempotent). A no-op on a host with nothing to hold one with. */
  acquire(): void
  /** Release the assertion. Safe to call when not held. */
  release(): void
}

/**
 * The command that holds a power assertion on `platform`, or null where there is none.
 *
 * - macOS: `caffeinate`, so the system does not idle-throttle (or sleep) the simulator/emulator while
 *   a session is active. `-di` also prevents display sleep, because a sleeping display parks the GPU
 *   and the render and encode pre-processing starve.
 * - Linux: `systemd-inhibit`, holding `idle:sleep` for as long as it runs. `tail -f /dev/null` is
 *   the command it keeps alive — `sleep infinity` is a GNU extension that busybox does not have.
 * - Windows: `SetThreadExecutionState` through PowerShell, held by the process that called it, so
 *   killing the process releases it.
 *
 * `TAPFLOW_ALLOW_DISPLAY_SLEEP` drops the display half everywhere. `platform`/`env` are injectable
 * for tests.
 */
export function sleepBlockerCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; detached: boolean } | null {
  if (platform === 'darwin') {
    return { file: 'caffeinate', args: [env.TAPFLOW_ALLOW_DISPLAY_SLEEP ? '-i' : '-di'], detached: false }
  }
  if (platform === 'linux') {
    return {
      file: 'systemd-inhibit',
      args: [
        '--what=idle:sleep',
        '--who=tapflow',
        '--why=an agent is streaming a device',
        '--mode=block',
        'tail',
        '-f',
        '/dev/null',
      ],
      // systemd-inhibit holds the lock and runs its command as a child, so releasing has to take the
      // whole group down — otherwise the lock goes and `tail` is left behind.
      detached: true,
    }
  }
  if (platform === 'win32') {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, plus ES_DISPLAY_REQUIRED unless display sleep is allowed.
    const flags = 2147483648 + 1 + (env.TAPFLOW_ALLOW_DISPLAY_SLEEP ? 0 : 2)
    const script = [
      "Add-Type -Namespace Tapflow -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
      `[void][Tapflow.Power]::SetThreadExecutionState([uint32]${flags})`,
      'while ($true) { Start-Sleep -Seconds 3600 }',
    ].join('; ')
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      detached: false,
    }
  }
  return null
}

/**
 * Holds a host power assertion while an agent runs, so a laptop does not sleep mid-session.
 *
 * Neither flag overrides battery CPU scaling. Partial but meaningful mitigation.
 * `platform`/`spawnFn`/`env` are injectable for tests.
 */
export function createSleepBlocker(
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
): SleepBlocker {
  let proc: ChildProcess | null = null
  let group = false
  let warned = false
  return {
    acquire(): void {
      if (proc) return
      const spec = sleepBlockerCommand(platform, env)
      if (!spec) return
      try {
        const child = spawnFn(spec.file, spec.args, spec.detached ? { stdio: 'ignore', detached: true } : { stdio: 'ignore' })
        proc = child
        group = spec.detached
        // Drop the handle on any termination (missing binary, external kill, exit) so a
        // later acquire() re-spawns. Guard on identity so a stale child's late event can't
        // null out a newer one.
        const clear = (): void => { if (proc === child) proc = null }
        child.once('error', (err) => {
          clear()
          // A host without the tool (Alpine, a container without systemd) gets no assertion at all.
          // Say so once: the alternative is a laptop that sleeps in the middle of a session, silently.
          if (!warned) {
            warned = true
            logger.warn(`could not hold a power assertion with ${spec.file}: ${err instanceof Error ? err.message : String(err)} — this machine may sleep during a session`)
          }
        })
        child.once('close', clear)
        child.once('exit', clear)
        child.unref()
      } catch {
        proc = null
      }
    },
    release(): void {
      if (proc && group && proc.pid) {
        try {
          process.kill(-proc.pid, 'SIGTERM')
        } catch {
          proc.kill()
        }
      } else {
        proc?.kill()
      }
      proc = null
    },
  }
}
