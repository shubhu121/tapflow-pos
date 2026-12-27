import { describe, it, expect, vi } from 'vitest'
import { getMachineId } from '../utils/machineId'

const IOREG = `+-o IOPlatformExpertDevice  <class IOPlatformExpertDevice>
    {
      "IOPlatformUUID" = "ABCD1234-5678-90EF-FEDC-BA0987654321"
      "IOPolledInterface" = "AppleARMWatchdogTimerHibernateHandler is not serializable"
    }`

const REG_QUERY = [
  '',
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography',
  '    MachineGuid    REG_SZ    8a1b2c3d-4e5f-6789-abcd-ef0123456789',
  '',
].join('\n')

describe('getMachineId', () => {
  it('extracts IOPlatformUUID from ioreg output (macOS)', () => {
    const execFn = vi.fn(() => IOREG)
    expect(getMachineId('darwin', execFn as never)).toBe('ABCD1234-5678-90EF-FEDC-BA0987654321')
    expect(execFn).toHaveBeenCalledWith('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' })
  })

  it('returns undefined when ioreg throws', () => {
    const execFn = vi.fn(() => { throw new Error('not found') })
    expect(getMachineId('darwin', execFn as never)).toBeUndefined()
  })

  it('returns undefined when the UUID is absent from the output', () => {
    const execFn = vi.fn(() => '+-o IOPlatformExpertDevice\n  { "Foo" = "bar" }')
    expect(getMachineId('darwin', execFn as never)).toBeUndefined()
  })

  it('reads /etc/machine-id on Linux, without running anything', () => {
    const execFn = vi.fn(() => IOREG)
    const readFile = vi.fn((file: string) => {
      if (file !== '/etc/machine-id') throw new Error('ENOENT')
      return 'ab12cd34ef5678901234567890abcdef\n'
    })
    expect(getMachineId('linux', execFn as never, readFile)).toBe('ab12cd34ef5678901234567890abcdef')
    expect(execFn).not.toHaveBeenCalled()
  })

  it('falls back to the dbus copy when /etc/machine-id is not there', () => {
    const readFile = vi.fn((file: string) => {
      if (file !== '/var/lib/dbus/machine-id') throw new Error('ENOENT')
      return '0123456789abcdef0123456789abcdef'
    })
    expect(getMachineId('linux', vi.fn() as never, readFile)).toBe('0123456789abcdef0123456789abcdef')
  })

  it('takes no id from a file that is not one, so two fresh hosts cannot collide', () => {
    // systemd writes `uninitialized` into an image that has never booted; every such host reads alike.
    const uninitialized = vi.fn(() => 'uninitialized\n')
    expect(getMachineId('linux', vi.fn() as never, uninitialized)).toBeUndefined()
    expect(getMachineId('linux', vi.fn() as never, () => 'not-a-machine-id')).toBeUndefined()
  })

  it('returns undefined on Linux when neither file can be read, or the file is empty', () => {
    const missing = vi.fn(() => { throw new Error('ENOENT') })
    expect(getMachineId('linux', vi.fn() as never, missing)).toBeUndefined()
    expect(getMachineId('linux', vi.fn() as never, () => '   \n')).toBeUndefined()
  })

  it('reads MachineGuid from the registry on Windows', () => {
    const execFn = vi.fn(() => REG_QUERY)
    expect(getMachineId('win32', execFn as never)).toBe('8a1b2c3d-4e5f-6789-abcd-ef0123456789')
    expect(execFn).toHaveBeenCalledWith('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8' })
  })

  it('returns undefined on Windows when reg fails or the value is absent', () => {
    expect(getMachineId('win32', vi.fn(() => { throw new Error('not found') }) as never)).toBeUndefined()
    expect(getMachineId('win32', vi.fn(() => 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\n') as never)).toBeUndefined()
  })

  it('returns undefined on a platform it knows nothing about', () => {
    const execFn = vi.fn(() => IOREG)
    expect(getMachineId('freebsd' as NodeJS.Platform, execFn as never, vi.fn() as never)).toBeUndefined()
    expect(execFn).not.toHaveBeenCalled()
  })
})
