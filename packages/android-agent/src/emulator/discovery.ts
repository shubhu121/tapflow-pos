import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'

const ANDROID_SUB_DIR = '.android'

export interface RunningDirOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  tmp?: string
  uid?: number
  exists?: (candidate: string) => boolean
}

function readEnv(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32') return env[key]
  const match = Object.keys(env).find((k) => k.toUpperCase() === key)
  return match === undefined ? undefined : env[match]
}

/**
 * `ConfigDirs::getUserDirectory` — the emulator's fallback root when the per-platform one is not set.
 * `ANDROID_EMULATOR_HOME` wins outright; the two prefs roots are used as `<root>/.android` when that
 * folder exists, and as `<root>` otherwise (Android Studio has always used them directly).
 */
function userDirectory(opts: Required<Pick<RunningDirOptions, 'platform' | 'env'>> & { home: string; tmp: string; exists: (c: string) => boolean }): string {
  const { env, platform, exists } = opts
  const emulatorHome = readEnv(env, 'ANDROID_EMULATOR_HOME', platform)
  if (emulatorHome) return emulatorHome
  for (const key of ['ANDROID_PREFS_ROOT', 'ANDROID_SDK_HOME'] as const) {
    const root = readEnv(env, key, platform)
    if (!root) continue
    const withSub = path.join(root, ANDROID_SUB_DIR)
    return exists(withSub) ? withSub : root
  }
  return path.join(opts.home || opts.tmp || '/tmp', ANDROID_SUB_DIR)
}

/**
 * Where a running emulator advertises itself (`pid_<pid>.ini`), in the order the emulator itself
 * resolves it — `ConfigDirs::getDiscoveryDirectory`: `%LOCALAPPDATA%\Temp` on Windows,
 * `$XDG_RUNTIME_DIR` on Linux, `$HOME/Library/Caches/TemporaryItems` on macOS, each falling back to
 * `<user directory>/.android` when the environment variable is missing.
 *
 * Every root this host could use is returned, not only the first: the emulator is often started by
 * something else (Android Studio, a login shell, a CI runner) whose environment is not the agent's,
 * so the directory it wrote to is not always the one this process would resolve.
 */
export function runningDirs(opts: RunningDirOptions = {}): string[] {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const home = opts.home ?? os.homedir()
  const tmp = opts.tmp ?? os.tmpdir()
  const exists = opts.exists ?? ((candidate: string) => fs.existsSync(candidate))
  const user = userDirectory({ platform, env, home, tmp, exists })

  const roots: string[] = []
  if (platform === 'win32') {
    const localAppData = readEnv(env, 'LOCALAPPDATA', platform)
    if (localAppData) roots.push(path.join(localAppData, 'Temp'))
    // The emulator honours TEMP/TMP like everything else on Windows, so a redirected temp directory
    // puts its discovery files somewhere LOCALAPPDATA\Temp does not name.
    for (const key of ['TEMP', 'TMP'] as const) {
      const temp = readEnv(env, key, platform)
      if (temp) roots.push(temp)
    }
    roots.push(tmp)
  } else if (platform === 'darwin') {
    const envHome = readEnv(env, 'HOME', platform)
    if (envHome) roots.push(path.join(envHome, 'Library', 'Caches', 'TemporaryItems'))
  } else {
    const runtime = readEnv(env, 'XDG_RUNTIME_DIR', platform)
    if (runtime) roots.push(runtime)
    const uid = opts.uid ?? process.getuid?.()
    if (uid !== undefined) {
      const runUser = path.join('/run', 'user', String(uid))
      if (exists(runUser)) roots.push(runUser)
    }
  }
  roots.push(user)

  const override = env['TAPFLOW_EMULATOR_RUNNING_DIR']
  const dirs = roots.map((root) => path.join(root, 'avd', 'running'))
  return override ? [override, ...dirs] : [...new Set(dirs)]
}

/** The directory this host would resolve first — `runningDirs()[0]`. */
export function runningDir(opts: RunningDirOptions = {}): string {
  return runningDirs(opts)[0]!
}

export interface RunningEmulator {
  consolePort: number | null // port.serial → ADB serial is `emulator-<consolePort>`
  grpcPort: number | null    // grpc.port
  avdId: string | null       // avd.id
}

/** Parse one emulator discovery .ini. Pure — unit-testable without the filesystem. */
export function parseDiscoveryIni(text: string): RunningEmulator {
  const get = (key: string): string | null => {
    const re = new RegExp(`^${key.replace(/\./g, '\\.')}=(.*)$`, 'm')
    const m = text.match(re)
    return m ? m[1].trim() : null
  }
  const num = (s: string | null): number | null => {
    if (s == null) return null
    const n = Number(s)
    return Number.isInteger(n) ? n : null
  }
  return {
    consolePort: num(get('port.serial')),
    grpcPort: num(get('grpc.port')),
    avdId: get('avd.id'),
  }
}

/** The console port encoded in an emulator serial (`emulator-5554` → 5554), or null if not an emulator. */
export function consolePortFromSerial(serial: string): number | null {
  const m = serial.match(/^emulator-(\d+)$/)
  return m ? Number(m[1]) : null
}

/** The gRPC port a running emulator advertises for the given serial, or null if not discoverable. */
export function discoverGrpcPort(serial: string, dirs: string | string[] = runningDirs()): number | null {
  const consolePort = consolePortFromSerial(serial)
  if (consolePort == null) return null
  for (const dir of typeof dirs === 'string' ? [dirs] : dirs) {
    let files: string[]
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('pid_') && f.endsWith('.ini'))
    } catch {
      continue // dir absent (no running emulators / non-default home)
    }
    for (const f of files) {
      try {
        const info = parseDiscoveryIni(fs.readFileSync(path.join(dir, f), 'utf8'))
        if (info.consolePort === consolePort && info.grpcPort != null) return info.grpcPort
      } catch {
        /* skip unreadable/partial ini */
      }
    }
  }
  return null
}

/** True if a TCP port can be bound on all interfaces (i.e. no emulator/process holds it yet). */
export function isTcpPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port) // no host → all interfaces, matching how the emulator binds `*:<grpc>`
  })
}
