/**
 * Where swarm wallets are kept, and which firmware they run.
 *
 * They live in their own folder, ~/.keepkey/emulator/swarm, encrypted with the same
 * key as the owner's emulator wallets. Nothing here can name a file outside it.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decrypt, encrypt, getOrCreateKey } from './emulator-keychain'
import { bundledEmulatorCandidates, listEmulatorBuilds, userEmulatorLibPath } from './emulator-library'
import { SwarmError, type SwarmLibrary, type SwarmStore } from './emulator-swarm'

/** macOS: take the lock with the open, and let the system drop it when the process ends. */
const EXCLUSIVE = process.platform === 'darwin' ? 0x20 /* O_EXLOCK */ | constants.O_NONBLOCK : 0

export function swarmStore(home = homedir(), key: () => Buffer = getOrCreateKey): SwarmStore {
  const dir = join(home, '.keepkey', 'emulator', 'swarm')
  const wallet = (id: string) => join(dir, `${id}.enc`)
  let kept: Buffer | undefined
  const secret = () => kept ??= key() // read once: on Windows each read starts a program, and every emulator waits for it
  return {
    list: () => existsSync(dir) ? readdirSync(dir).filter(name => /^[a-z0-9][a-z0-9-]{0,31}\.enc$/.test(name)).map(name => name.slice(0, -4)) : [],
    load: id => existsSync(wallet(id)) ? decrypt(readFileSync(wallet(id)), secret()) : null,
    save(id, flash) {
      const next = `${wallet(id)}.new`
      writeFileSync(next, encrypt(Buffer.from(flash.buffer, flash.byteOffset, flash.length), secret()), { mode: 0o600 })
      renameSync(next, wallet(id)) // the old image stays whole until the new one is
    },
    erase(id) { rmSync(wallet(id)); rmSync(join(dir, `${id}.lock`), { force: true }) },
    lock(id) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      // ponytail: other systems rely on one Desktop per channel; add a lock there if a second one ever runs a swarm.
      let file: number
      try { file = openSync(join(dir, `${id}.lock`), constants.O_RDWR | constants.O_CREAT | EXCLUSIVE, 0o600) }
      catch (error) {
        if (!['EAGAIN', 'EWOULDBLOCK'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        throw new SwarmError(409, `${id} is open in another KeepKey Desktop.`)
      }
      return () => closeSync(file)
    },
  }
}

/** A build the picker lists, or the app's own (null). The child checks the hash again as it loads. */
export function swarmLibrary(importDir: string, build: string | null): SwarmLibrary {
  const path = build === null
    ? [...bundledEmulatorCandidates(importDir, process.cwd()), userEmulatorLibPath()].find(file => existsSync(file))
    : listEmulatorBuilds(undefined, undefined, { importDir }).find(entry => entry.id === build)?.path
  if (!path) throw new SwarmError(400, build === null ? 'This app has no emulator firmware.' : 'That emulator firmware is not installed.')
  const sha256 = createHash('sha256').update(new Uint8Array(readFileSync(path))).digest('hex')
  if (build !== null && sha256 !== build) throw new SwarmError(400, 'That emulator firmware does not match its own name.')
  return { path, sha256 }
}
