import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import { createSleepBlocker, sleepBlockerCommand } from '../utils/power'

function fakeProc(pid?: number) {
  const e = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn>; pid?: number }
  e.kill = vi.fn()
  e.unref = vi.fn()
  if (pid !== undefined) e.pid = pid
  return e
}

function decodePowerShell(args: string[]): string {
  return Buffer.from(args[args.length - 1]!, 'base64').toString('utf16le')
}

/** A spawn mock that records the argv the blocker was started with. */
function spawnMock() {
  return vi.fn((_file: string, _args: string[], _opts?: unknown) => fakeProc())
}

describe('createSleepBlocker', () => {
  it('is a complete no-op on a platform with nothing to hold an assertion with', () => {
    const spawnFn = vi.fn(() => fakeProc())
    const b = createSleepBlocker('freebsd' as NodeJS.Platform, spawnFn as never)
    b.acquire()
    b.release()
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it('spawns `caffeinate -di` on acquire by default (prevents display sleep too)', () => {
    const spawnFn = vi.fn(() => fakeProc())
    const b = createSleepBlocker('darwin', spawnFn as never, {})
    b.acquire()
    expect(spawnFn).toHaveBeenCalledOnce()
    expect(spawnFn).toHaveBeenCalledWith('caffeinate', ['-di'], { stdio: 'ignore' })
  })

  it('falls back to `caffeinate -i` when TAPFLOW_ALLOW_DISPLAY_SLEEP is set', () => {
    const spawnFn = vi.fn(() => fakeProc())
    const b = createSleepBlocker('darwin', spawnFn as never, { TAPFLOW_ALLOW_DISPLAY_SLEEP: '1' })
    b.acquire()
    expect(spawnFn).toHaveBeenCalledWith('caffeinate', ['-i'], { stdio: 'ignore' })
  })

  it('holds an idle and sleep inhibitor on Linux', () => {
    const spawnFn = spawnMock()
    createSleepBlocker('linux', spawnFn as never, {}).acquire()
    const [file, args, opts] = spawnFn.mock.calls[0]!
    expect(file).toBe('systemd-inhibit')
    expect(args).toEqual(expect.arrayContaining(['--what=idle:sleep', '--mode=block', 'tail', '-f', '/dev/null']))
    expect(opts).toMatchObject({ stdio: 'ignore', detached: true })
  })

  it('holds an execution-state request on Windows, display included unless allowed to sleep', () => {
    const spawnFn = spawnMock()
    createSleepBlocker('win32', spawnFn as never, {}).acquire()
    const [file, args] = spawnFn.mock.calls[0]!
    expect(file).toBe('powershell.exe')
    expect(args).toContain('-EncodedCommand')
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
    expect(decodePowerShell(args)).toContain('SetThreadExecutionState([uint32]2147483651)')

    const plain = spawnMock()
    createSleepBlocker('win32', plain as never, { TAPFLOW_ALLOW_DISPLAY_SLEEP: '1' }).acquire()
    expect(decodePowerShell(plain.mock.calls[0]![1])).toContain('SetThreadExecutionState([uint32]2147483649)')
  })

  it('is idempotent — repeated acquire spawns once', () => {
    const spawnFn = vi.fn(() => fakeProc())
    const b = createSleepBlocker('darwin', spawnFn as never)
    b.acquire()
    b.acquire()
    b.acquire()
    expect(spawnFn).toHaveBeenCalledOnce()
  })

  it('kills the process on release and can re-acquire afterwards', () => {
    const procs: ReturnType<typeof fakeProc>[] = []
    const spawnFn = vi.fn(() => { const p = fakeProc(); procs.push(p); return p })
    const b = createSleepBlocker('darwin', spawnFn as never)
    b.acquire()
    b.release()
    expect(procs[0].kill).toHaveBeenCalledOnce()
    b.acquire()
    expect(spawnFn).toHaveBeenCalledTimes(2)
  })

  // systemd-inhibit holds the lock and runs its command as a child, so the group goes, not just the parent.
  it('releases a detached blocker by its process group', () => {
    const proc = fakeProc(4321)
    const spawnFn = vi.fn(() => proc)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const b = createSleepBlocker('linux', spawnFn as never, {})
    b.acquire()
    b.release()
    expect(kill).toHaveBeenCalledWith(-4321, 'SIGTERM')
    expect(proc.kill).not.toHaveBeenCalled()
    kill.mockRestore()
  })

  it('falls back to killing the process when the group is already gone', () => {
    const proc = fakeProc(4321)
    const spawnFn = vi.fn(() => proc)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('ESRCH') })
    const b = createSleepBlocker('linux', spawnFn as never, {})
    b.acquire()
    b.release()
    expect(proc.kill).toHaveBeenCalledOnce()
    kill.mockRestore()
  })

  it.each(['error', 'close', 'exit'] as const)(
    're-acquires after the process emits %s (the blocker died externally)',
    (event) => {
      const procs: ReturnType<typeof fakeProc>[] = []
      const spawnFn = vi.fn(() => { const p = fakeProc(); procs.push(p); return p })
      const b = createSleepBlocker('darwin', spawnFn as never)
      b.acquire()
      procs[0].emit(event) // handle should be dropped
      b.acquire()
      expect(spawnFn).toHaveBeenCalledTimes(2)
    },
  )

  it("a stale child's late termination does not clear a newer process", () => {
    const procs: ReturnType<typeof fakeProc>[] = []
    const spawnFn = vi.fn(() => { const p = fakeProc(); procs.push(p); return p })
    const b = createSleepBlocker('darwin', spawnFn as never)
    b.acquire()           // procs[0] held
    b.release()           // proc cleared
    b.acquire()           // procs[1] now held
    procs[0].emit('exit') // late event from the released child — must be ignored
    b.acquire()           // should be a no-op: procs[1] is still current
    expect(spawnFn).toHaveBeenCalledTimes(2)
  })

  it('does not throw if spawn itself throws', () => {
    const spawnFn = vi.fn(() => { throw new Error('boom') })
    const b = createSleepBlocker('darwin', spawnFn as never)
    expect(() => b.acquire()).not.toThrow()
  })
})

describe('sleepBlockerCommand', () => {
  it('answers null on a platform with no blocker, and a command everywhere else', () => {
    expect(sleepBlockerCommand('freebsd' as NodeJS.Platform, {})).toBeNull()
    expect(sleepBlockerCommand('darwin', {})?.file).toBe('caffeinate')
    expect(sleepBlockerCommand('linux', {})?.file).toBe('systemd-inhibit')
    expect(sleepBlockerCommand('win32', {})?.file).toBe('powershell.exe')
  })
})
