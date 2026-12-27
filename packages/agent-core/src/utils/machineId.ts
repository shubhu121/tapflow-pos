import { execFileSync } from 'child_process'
import { readFileSync } from 'node:fs'

/** Where Linux keeps the id systemd and dbus share; the second is the older copy. */
const LINUX_ID_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id']

/**
 * Stable per-machine id, used by the relay to dedup an agent's stale socket on re-register without
 * false-positives. Unlike os.hostname() it is unique per machine (two hosts can share a hostname),
 * and it survives reboots and reconnects.
 *
 * Each host answers from its own source: `IOPlatformUUID` on macOS, `/etc/machine-id` on Linux,
 * `MachineGuid` from the registry on Windows. A host with no answer — or any failure — gets
 * `undefined`, and callers fall back to the hostname.
 *
 * `platform`/`execFn`/`readFile` are injectable for tests.
 */
export function getMachineId(
  platform: NodeJS.Platform = process.platform,
  execFn: typeof execFileSync = execFileSync,
  readFile: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): string | undefined {
  if (platform === 'darwin') {
    try {
      const out = execFn('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' }) as string
      return out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1]
    } catch {
      return undefined
    }
  }
  if (platform === 'linux') {
    for (const file of LINUX_ID_FILES) {
      try {
        const id = readFile(file).trim()
        // Only a real id counts. systemd writes `uninitialized` into a fresh image, and every such
        // host would then report the same identity — which the relay reads as one agent re-registering
        // and evicts the other one's socket.
        if (/^[0-9a-f]{32}$/i.test(id)) return id
      } catch {
        // Not there, or not readable — the next file, then the hostname at the caller.
      }
    }
    return undefined
  }
  if (platform === 'win32') {
    try {
      const out = execFn('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8' }) as string
      return out.match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1]
    } catch {
      return undefined
    }
  }
  return undefined
}
