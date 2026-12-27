import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseDiscoveryIni, consolePortFromSerial, discoverGrpcPort, runningDirs } from '../emulator/discovery'

// A real emulator discovery .ini (trimmed).
const SAMPLE = `emulator.build=15507667
avd.id=Galaxy_S23_API_35
port.serial=5554
port.adb=5555
avd.name=Galaxy S23 API 35
cmdline="emulator" "-avd" "Galaxy_S23_API_35" "-grpc" "8554"
grpc.port=8554
`

describe('parseDiscoveryIni', () => {
  it('extracts console port, grpc port, and avd id', () => {
    expect(parseDiscoveryIni(SAMPLE)).toEqual({ consolePort: 5554, grpcPort: 8554, avdId: 'Galaxy_S23_API_35' })
  })

  it('returns nulls when fields are absent', () => {
    expect(parseDiscoveryIni('emulator.build=1\n')).toEqual({ consolePort: null, grpcPort: null, avdId: null })
  })

  it('does not confuse port.adb with port.serial', () => {
    expect(parseDiscoveryIni(SAMPLE).consolePort).toBe(5554) // not 5555
  })

  it('reads a non-default grpc port (the multi-emulator fix)', () => {
    const ini = 'port.serial=5556\ngrpc.port=8556\n'
    expect(parseDiscoveryIni(ini)).toMatchObject({ consolePort: 5556, grpcPort: 8556 })
  })
})

describe('consolePortFromSerial', () => {
  it('parses emulator-NNNN', () => {
    expect(consolePortFromSerial('emulator-5554')).toBe(5554)
    expect(consolePortFromSerial('emulator-5582')).toBe(5582)
  })
  it('returns null for non-emulator serials', () => {
    expect(consolePortFromSerial('R5CT30XXXX')).toBeNull()
    expect(consolePortFromSerial('emulator-')).toBeNull()
  })
})

describe('discoverGrpcPort', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

  function makeRunningDir(inis: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tapflow-disco-'))
    dirs.push(dir)
    for (const [name, text] of Object.entries(inis)) fs.writeFileSync(path.join(dir, name), text)
    return dir
  }

  it('returns the grpc port for the matching serial', () => {
    const dir = makeRunningDir({
      'pid_100.ini': 'port.serial=5554\ngrpc.port=8554\n',
      'pid_200.ini': 'port.serial=5556\ngrpc.port=8556\n',
    })
    expect(discoverGrpcPort('emulator-5554', dir)).toBe(8554)
    expect(discoverGrpcPort('emulator-5556', dir)).toBe(8556)
  })

  it('returns null when no running emulator matches the serial', () => {
    const dir = makeRunningDir({ 'pid_100.ini': 'port.serial=5554\ngrpc.port=8554\n' })
    expect(discoverGrpcPort('emulator-5600', dir)).toBeNull()
  })

  it('returns null for a missing directory or non-emulator serial', () => {
    expect(discoverGrpcPort('emulator-5554', '/no/such/dir')).toBeNull()
    expect(discoverGrpcPort('physical-device')).toBeNull()
  })

  it('reads a later directory when the first has no match', () => {
    const empty = makeRunningDir({})
    const dir = makeRunningDir({ 'pid_300.ini': 'port.serial=5560\ngrpc.port=8560\n' })
    expect(discoverGrpcPort('emulator-5560', [empty, dir])).toBe(8560)
  })
})

describe('runningDirs', () => {
  const none = () => false

  it('resolves the macOS root the emulator writes to', () => {
    const dirs = runningDirs({ platform: 'darwin', env: { HOME: '/Users/me' }, home: '/Users/me', exists: none })
    expect(dirs[0]).toBe(path.join('/Users/me', 'Library', 'Caches', 'TemporaryItems', 'avd', 'running'))
  })

  it('resolves XDG_RUNTIME_DIR on Linux, then /run/user/<uid>, then the user directory', () => {
    const dirs = runningDirs({
      platform: 'linux',
      env: { XDG_RUNTIME_DIR: '/run/user/1000' },
      home: '/home/me',
      uid: 1000,
      exists: (c) => c === '/run/user/1000',
    })
    expect(dirs).toEqual([
      path.join('/run/user/1000', 'avd', 'running'),
      path.join('/home/me', '.android', 'avd', 'running'),
    ])
  })

  it('falls back to /run/user/<uid> when XDG_RUNTIME_DIR is not set', () => {
    const dirs = runningDirs({ platform: 'linux', env: {}, home: '/home/me', uid: 501, exists: (c) => c === '/run/user/501' })
    expect(dirs[0]).toBe(path.join('/run/user/501', 'avd', 'running'))
  })

  it('resolves %LOCALAPPDATA%\\Temp on Windows, whatever case the variable has', () => {
    const dirs = runningDirs({
      platform: 'win32',
      env: { LocalAppData: 'C:\\Users\\me\\AppData\\Local' },
      home: 'C:\\Users\\me',
      exists: none,
    })
    expect(dirs[0]).toBe(path.join('C:\\Users\\me\\AppData\\Local', 'Temp', 'avd', 'running'))
  })

  it('also looks in TEMP/TMP on Windows, which a redirected temp directory moves', () => {
    const dirs = runningDirs({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', TEMP: 'D:\\tmp' },
      home: 'C:\\Users\\me',
      tmp: 'C:\\Users\\me\\AppData\\Local\\Temp',
      exists: none,
    })
    expect(dirs).toContain(path.join('D:\\tmp', 'avd', 'running'))
    expect(dirs).toContain(path.join('C:\\Users\\me\\AppData\\Local\\Temp', 'avd', 'running'))
  })

  it('falls back to the emulator user directory when the platform root is unset', () => {
    const dirs = runningDirs({ platform: 'linux', env: {}, home: '/home/me', uid: undefined, exists: none })
    expect(dirs).toEqual([path.join('/home/me', '.android', 'avd', 'running')])
  })

  it('honours ANDROID_EMULATOR_HOME, and the prefs roots as <root>/.android when that exists', () => {
    expect(runningDirs({ platform: 'linux', env: { ANDROID_EMULATOR_HOME: '/opt/emu' }, home: '/home/me', exists: none })[0])
      .toBe(path.join('/opt/emu', 'avd', 'running'))
    expect(runningDirs({
      platform: 'linux', env: { ANDROID_SDK_HOME: '/opt/sdk' }, home: '/home/me', exists: (c) => c === path.join('/opt/sdk', '.android'),
    })[0]).toBe(path.join('/opt/sdk', '.android', 'avd', 'running'))
    expect(runningDirs({ platform: 'linux', env: { ANDROID_SDK_HOME: '/opt/sdk' }, home: '/home/me', exists: none })[0])
      .toBe(path.join('/opt/sdk', 'avd', 'running'))
  })

  it('puts TAPFLOW_EMULATOR_RUNNING_DIR first', () => {
    const dirs = runningDirs({ platform: 'linux', env: { TAPFLOW_EMULATOR_RUNNING_DIR: '/custom/running', XDG_RUNTIME_DIR: '/run/user/1000' }, home: '/home/me', exists: none })
    expect(dirs[0]).toBe('/custom/running')
    expect(dirs).toContain(path.join('/run/user/1000', 'avd', 'running'))
  })
})
