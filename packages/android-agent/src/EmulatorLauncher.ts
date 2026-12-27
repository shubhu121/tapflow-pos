import { execFile, spawn, spawnSync } from 'child_process'
import { readdirSync } from 'node:fs'
import { promisify } from 'util'
import { createLogger, PlatformError } from '@tapflowio/agent-core'
import { getAdbPath, getEmulatorPath } from './sdk.js'

const execFileAsync = promisify(execFile)
const logger = createLogger('android-agent:emulator')

export interface EmulatorLaunchOpts {
  // Opt-in audio output; default off keeps `-no-audio` so the video-only path is unchanged.
  audio?: boolean
  // `-gpu` mode. `host` unless `defaultGpuMode` says otherwise (a Linux host with no display and no GPU).
  gpu?: string
  // Full reset (#447) — wipe `userdata` before booting, the counterpart to iOS's `simctl erase`.
  // `-no-snapshot` below is **not** this: it is a cold boot, which skips the snapshot and keeps
  // userdata, so nothing here erased anything until this flag existed.
  wipeData?: boolean
}

/** What a `pgrep` for this AVD's qemu process could establish.
 *
 *  `'unknown'` is the member that matters and the one a boolean cannot hold: `pgrep` exits 1 when
 *  it finds nothing, and fails to run at all when it is absent — and those are opposite facts.
 *  Collapsing them reads "I could not look" as "nothing is there", which is safe for the audio tap
 *  (it just does not mute) and unsafe for Full reset (it wipes nothing and says it did). */
export type EmulatorProbe = { state: 'running'; pid: number } | { state: 'gone' } | { state: 'unknown' }

/** What a process lookup runs, so the Windows path can be exercised on any host. */
export interface ProbeDeps {
  platform?: NodeJS.Platform
  run?: typeof spawnSync
}

/** How long a process lookup may take before it counts as "could not look". */
const PROBE_TIMEOUT_MS = 10_000

// Windows has no pgrep, and neither tasklist nor wmic reports a command line (wmic is also gone from
// current Windows 11). CIM does, so the query asks for every qemu process and the match happens
// here. -EncodedCommand carries the script as base64 UTF-16LE, which keeps a name holding quotes,
// dollars or backticks out of PowerShell's parser entirely.
const WINDOWS_PROCESS_QUERY =
  // Redirected stdout arrives in the console code page otherwise, and a non-ASCII AVD name in a command
  // line would not match the pattern below — which reads as "gone" while qemu is still holding the AVD.
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; ' +
  "$ErrorActionPreference='SilentlyContinue'; " +
  'Get-CimInstance Win32_Process | Where-Object { $_.Name -like ' + "'qemu*'" + ' } | ' +
  'ForEach-Object { $_.ProcessId.ToString() + [char]9 + $_.CommandLine }'

function windowsProcessQuery(): { file: string; args: string[] } {
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_PROCESS_QUERY, 'utf16le').toString('base64')],
  }
}

/**
 * The `-gpu` mode to launch with: `host`, except on a Linux host with no display and no GPU, where
 * the emulator's host GL has nothing to create a context on and the process exits at startup.
 * `TAPFLOW_ANDROID_GPU` overrides both.
 */
export function defaultGpuMode(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  hasRenderNode: () => boolean = linuxHasRenderNode,
): string {
  const override = env['TAPFLOW_ANDROID_GPU']
  if (override) return override
  if (platform !== 'linux') return 'host'
  return hasRenderNode() ? 'host' : 'swiftshader_indirect'
}

/**
 * Whether this host has a GPU render node, which is what `-gpu host` needs. A display variable is not
 * it: Xvfb, a VNC session and X-forwarding all set one over a machine with no GPU at all.
 */
function linuxHasRenderNode(): boolean {
  try {
    return readdirSync('/dev/dri').some((name) => name.startsWith('renderD'))
  } catch {
    return false
  }
}

/**
 * Ask whether a qemu process is holding this AVD, keeping "no" and "cannot tell" apart.
 *
 * The qemu process embeds `-avd <name>` in its command line. `pgrep` reports "no match" by exiting
 * **1**, which is an answer; a `pgrep` that cannot run, or that fails for its own reasons, reports
 * nothing usable at all, which is not.
 */
export function probeEmulator(avdName: string, deps: ProbeDeps = {}): EmulatorProbe {
  // `spawnSync` rather than `execFileSync`, which is the same call plus a throw: the two outcomes
  // this has to separate arrive as `status` and `error`, and turning both into one exception only
  // to reconstruct the difference from its properties loses information on the way.
  //
  // The pattern matches the **whole** `-avd` argument. Without the boundaries, `Pixel` matches a
  // running `-avd Pixel_8` (verified with `pgrep -f`), which for the audio tap meant muting the
  // wrong emulator and here would mean sending SIGTERM to it. POSIX character classes rather than
  // `\b`, because `pgrep -f` matches with an extended regex and word boundaries are not portable
  // there. Metacharacters in the name are escaped so an AVD like "Pixel.7" cannot alter the pattern.
  // A NUL cannot travel in an argv, so `spawnSync` **throws** on it instead of reporting through `error`,
  // and every caller reads the result rather than catching. The name comes from a device id a browser
  // sent (`device:shutdown` validates it only as a string), and a throw there answered nothing at all.
  if (avdName.includes('\0')) return { state: 'unknown' }
  const esc = avdName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const run = deps.run ?? spawnSync
  if ((deps.platform ?? process.platform) === 'win32') return probeWindows(esc, run)
  const r = run(
    'pgrep',
    // `emulator @Name` reaches qemu as `@Name`, with no `-avd` (measured 2026-12-11): without that form a running
    // emulator started so read as gone, and a Full reset would wipe under it.
    ['-f', `qemu-system.*[[:space:]](-avd[[:space:]]|@)${esc}([[:space:]]|$)`],
    { encoding: 'utf8' },
  )

  // Could not run pgrep at all — absent, not executable. Not the same as finding nothing.
  if (r.error || r.status === null) return { state: 'unknown' }
  // **Only exit 1 is pgrep saying it looked and found nothing.** 2 is a syntax error and 3 is a
  // fatal one; reading either as "gone" would let a wipe relaunch past an emulator still holding
  // the AVD, which is the failure this whole probe exists to prevent.
  if (r.status === 1) return { state: 'gone' }
  if (r.status !== 0) return { state: 'unknown' }

  // Exit 0 means it matched something, so unparseable output is "cannot tell", never "nothing".
  // `> 0` and not merely finite: `process.kill(0, …)` signals the caller's whole process group.
  const pid = parseInt((r.stdout ?? '').trim().split('\n')[0] ?? '', 10)
  return Number.isInteger(pid) && pid > 0 ? { state: 'running', pid } : { state: 'unknown' }
}

/**
 * The Windows half of the probe: one CIM query, then the same "is this AVD's qemu" question asked of
 * each command line. The name may be quoted there (`-avd "Pixel 7"`), which the POSIX pattern cannot
 * allow for. No output with a clean exit is "gone" — the query ran and matched nothing; an error or a
 * non-zero exit is "cannot tell", exactly as with pgrep.
 */
function probeWindows(esc: string, run: typeof spawnSync): EmulatorProbe {
  const { file, args } = windowsProcessQuery()
  const r = run(file, args, { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, windowsHide: true })
  if (r.error || r.status === null || r.status !== 0) return { state: 'unknown' }
  const pattern = new RegExp(`(?:^|\\s)(?:-avd\\s|@)"?${esc}"?(?:\\s|$)`)
  for (const line of (r.stdout ?? '').split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const pid = parseInt(line.slice(0, tab), 10)
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (pattern.test(line.slice(tab + 1))) return { state: 'running', pid }
  }
  return { state: 'gone' }
}

/**
 * The running emulator's qemu PID, or null. Used to point the macOS mute-only audio tap at the
 * emulator's host process so its audio doesn't leak to the agent Mac's speakers (#341).
 *
 * **Deliberately still collapses `unknown` into null.** That caller's worst case is that it does
 * not mute, so "could not look" and "not running" really are the same answer there. A caller for
 * which they differ must use `probeEmulator` — see `waitForExit`, where the difference is a wiped
 * device versus a lie about one.
 */
export function findEmulatorPid(avdName: string): number | null {
  const probe = probeEmulator(avdName)
  return probe.state === 'running' ? probe.pid : null
}

/**
 * Ask this AVD's emulator process to stop, without going through adb.
 *
 * `adb emu kill` is the graceful route and the one to prefer — but it needs a serial, and a serial
 * only exists once `adb devices` reports the emulator as `device`. An emulator that is still coming
 * up, or one whose adb server was restarted underneath it, has a live process and no serial, and
 * that is exactly the state Full reset must be able to clear (#447): a second emulator on the same
 * AVD would race the lock file.
 *
 * Only ever called on the wipe path, which is what makes SIGTERM acceptable — the user data this
 * could corrupt is being discarded in the next breath. Do not reach for this on an ordinary
 * shutdown, where a clean console stop is worth waiting for.
 *
 * Returns whether a process was signalled; `false` means there was nothing to stop.
 */
export function stopEmulatorProcess(avdName: string): boolean {
  const pid = findEmulatorPid(avdName)
  if (pid === null) return false
  try {
    process.kill(pid, 'SIGTERM')
    return true
  } catch {
    // Already gone between the lookup and the signal, or not ours to signal. `waitForExit` is what
    // decides whether the AVD is actually free, so a failure here is not the answer to that.
    return false
  }
}

/** Build the emulator CLI args. Pure + exported so the `-no-audio` gating is unit-testable. */
export function buildEmulatorArgs(avdName: string, grpcPort?: number, opts?: EmulatorLaunchOpts): string[] {
  const args = ['-avd', avdName]
  if (!opts?.audio) args.push('-no-audio')
  args.push('-no-snapshot', '-no-window', '-gpu', opts?.gpu ?? 'host')
  if (opts?.wipeData) args.push('-wipe-data')
  if (grpcPort !== undefined) args.push('-grpc', String(grpcPort))
  return args
}

export class EmulatorLauncher {
  /** `grpcPort`, when set, opens the emulator's unprotected localhost gRPC endpoint
   *  (`-grpc <port>`) for host-side screen capture + input — the same trust boundary as
   *  scrcpy's localhost ADB. Verified to work under `-no-window` headless. */
  launch(avdName: string, grpcPort?: number, opts?: EmulatorLaunchOpts): void {
    const args = buildEmulatorArgs(avdName, grpcPort, { ...opts, gpu: opts?.gpu ?? defaultGpuMode() })
    const proc = spawn(getEmulatorPath(), args, {
      detached: true,
      stdio: 'ignore',
    })
    proc.on('error', (err) => logger.error(`emulator launch failed: ${err.message}`))
    proc.unref()
  }

  async findSerial(avdName: string, timeoutMs = 30_000): Promise<string> {
    const adb = getAdbPath()
    const deadline = Date.now() + timeoutMs

    while (Date.now() < deadline) {
      try {
        const { stdout } = await execFileAsync(adb, ['devices'])
        const serials = stdout
          .split('\n')
          .slice(1)
          .map((l) => l.split('\t'))
          .filter(([s, state]) => s?.startsWith('emulator-') && state?.trim() === 'device')
          .map(([s]) => s.trim())

        for (const serial of serials) {
          const { stdout: name } = await execFileAsync(adb, [
            '-s', serial, 'emu', 'avd', 'name',
          ])
          if (name.split('\n')[0].trim() === avdName) return serial
        }
      } catch { /* not ready yet */ }

      await new Promise((r) => setTimeout(r, 2_000))
    }

    throw new PlatformError(`Could not find emulator serial for AVD "${avdName}" within ${timeoutMs / 1000}s`)
  }

  /** How long a `sys.boot_completed` poll may run. Named rather than inline **so a check can read it**:
   *  a relay client that gives up before this does reports a bare timeout for a boot that was proceeding
   *  normally (#549), and the two numbers live in different packages. A caller may still pass its own —
   *  which the check cannot see, and says so. */
  static readonly BOOT_READY_TIMEOUT_MS = 120_000

  /** How long to wait for a stopped emulator's qemu process to actually exit. */
  static readonly EXIT_TIMEOUT_MS = 30_000

  /**
   * Wait until no qemu process is holding this AVD.
   *
   * `adb emu kill` returns as soon as the emulator console accepts it, and the process dies some
   * time after — so a relaunch issued immediately races the AVD directory's lock file. Only Full
   * reset (#447) needs this, because it is the one path that stops an emulator to start it again.
   *
   * **Throws on timeout, and that is the whole point.** Proceeding to launch looks like the
   * forgiving choice and is the dangerous one: the second emulator loses the lock and exits, and
   * nothing here notices — `launch` spawns `detached` with `stdio: 'ignore'` and reads no exit
   * code, while `findSerial` scans `adb devices` for **any** emulator answering to this AVD name,
   * so it returns the survivor. `waitForBoot` then passes instantly against a device that is
   * already up, and the session reports Full reset complete on a device that was never wiped.
   * A failed boot the tester can see beats a silent lie about erasing their data.
   *
   * **A probe that cannot look is a failure too**, not a pass. `pgrep` answers "no match" and
   * "I am not installed" through the same thrown error, and reading the second as the first is the
   * same lie by a different door: it returns at once, the launch races a lock that may still be
   * held, and the survivor is reported as a completed wipe. `probeEmulator` keeps them apart and
   * this refuses the one it cannot confirm. `findEmulatorPid` still collapses them for the audio
   * tap, where the worst case is silence rather than a false result.
   */
  async waitForExit(avdName: string, timeoutMs = EmulatorLauncher.EXIT_TIMEOUT_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const probe = probeEmulator(avdName)
      if (probe.state === 'gone') return
      if (probe.state === 'unknown') {
        throw new PlatformError(
          `Could not tell whether emulator "${avdName}" had stopped (process lookup unavailable), ` +
          'so it was not relaunched — a wipe that cannot be confirmed would be reported as done.',
        )
      }
      if (Date.now() >= deadline) {
        throw new PlatformError(
          `Emulator "${avdName}" was still running ${timeoutMs / 1000}s after being asked to stop, ` +
          'so it could not be wiped and relaunched.',
        )
      }
      // Every poll is a process lookup. On Windows that is a PowerShell start and a WMI query, so the
      // interval is longer there; the wait is bounded by EXIT_TIMEOUT_MS either way.
      await new Promise((r) => setTimeout(r, process.platform === 'win32' ? 1_000 : 200))
    }
  }

  async waitForBoot(serial: string, timeoutMs = EmulatorLauncher.BOOT_READY_TIMEOUT_MS): Promise<void> {
    const adb = getAdbPath()

    // Wait for device to appear in ADB
    await execFileAsync(adb, ['-s', serial, 'wait-for-device'])

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const { stdout } = await execFileAsync(adb, [
          '-s', serial, 'shell', 'getprop', 'sys.boot_completed',
        ])
        if (stdout.trim() === '1') return
      } catch { /* not ready */ }
      await new Promise((r) => setTimeout(r, 3_000))
    }

    throw new PlatformError(`Emulator ${serial} did not finish booting within ${timeoutMs / 1000}s`)
  }
}
