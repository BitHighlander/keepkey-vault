/**
 * One emulator, one process: how KeepKey Desktop starts emulator-child.ts.
 *
 * A firmware library is never loaded into Desktop itself. It runs in a child, so one that
 * hangs or crashes ends alone. On macOS the system also fences the child off: no network,
 * no USB (a KeepKey may be plugged in), no writing files, no other programs, and under
 * /Users, on other disks, in the temporary folders and from terminals nothing to read but
 * itself. Without that fence it does not start. Windows has none: only run firmware you
 * trust there. Nothing here protects the one wallet an emulator is given: its firmware may
 * change it at will, as on a KeepKey.
 */
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const FLASH_SIZE = 1024 * 1024
const CONFINE = '/usr/bin/sandbox-exec'

/** A packaged app keeps the child's program beside its library; a checkout has it here. */
export function emulatorChildFile(): string {
  const packaged = join(import.meta.dir, '../emulator/child.ts')
  return existsSync(packaged) ? packaged : join(import.meta.dir, 'emulator-child.ts')
}

export function spawnEmulator(childFile: string, library: string, on: { message(message: any): void; exit(how: string): void }, env: Record<string, string> = {}) {
  const command = [process.execPath, '--no-install', '--no-env-file', childFile]
  const confined = existsSync(CONFINE)
  if (!confined && process.platform === 'darwin') throw new Error(`This Mac has no ${CONFINE}, which keeps an emulator away from your files. Nothing was started.`)
  const child = Bun.spawn(confined ? [CONFINE, '-p', confinement(command[0], childFile, library), ...command] : command, {
    cwd: '/', stdio: ['ignore', 'ignore', 'ignore'], serialization: 'advanced', windowsHide: true,
    env: { PATH: '/usr/bin:/bin', ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }), ...env }, // Windows programs do not start without SystemRoot
    ipc: message => on.message(message),
    onExit: (_child, code, signal) => on.exit(String(signal ?? code)),
  })
  return { child, confined }
}

/** The child runs firmware someone picked, so the size of what it sends is not taken on trust. */
export function bytes(data: unknown, length: number): Uint8Array {
  if (!(data instanceof Uint8Array) || data.length !== length || data.buffer.byteLength !== length) throw new Error('It sent something of the wrong size.')
  return data
}

/** Why it says it failed. Anything but text is not even turned into text: that can take minutes. */
export function complaint(message: unknown): string {
  return typeof message === 'string' ? message.slice(0, 1000) : 'It failed.' // why a library does not load comes after its path, up to four times
}

/** macOS: what one emulator may do. Of the places it may not read, it may read its library, this app's
 *  Bun and its own program, and list the folder that program is in (Bun looks it up there).
 *  One rule name that some macOS does not know refuses the whole fence, and then nothing starts. */
function confinement(bun: string, childFile: string, library: string): string {
  const path = (value: string) => JSON.stringify(realpathSync(value))
  return `(version 1)(allow default)
(deny network*)(deny iokit-open)(deny mach-lookup)(deny signal)(deny file-write*)(deny process-fork)(deny process-exec*)(allow process-exec (literal ${path(bun)}))
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath ${path(homedir())}) (regex #"^/dev/(tty|cu)")
 (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath "/private/var/folders"))
(allow file-read* (literal ${path(bun)}) (literal ${path(dirname(childFile))}) (literal ${path(childFile)}) (literal ${path(library)}))`
}
