/**
 * For tests that run the real src/bun/emulator.ts and emulator-keychain.ts. They run the test
 * file once more with a home folder of its own: the wallets land there, and a stand-in for
 * macOS's `security` command holds their key. The owner's wallets and Keychain are out of reach.
 *
 * Bun reads HOME once, when it starts, so a test cannot move its own home.
 */
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { emulatorBuildPath, selectEmulatorBuild } from '../../src/bun/emulator-library'

export const KEY = Buffer.alloc(32, 7)
const NAME = 'kk-own-home-'

const inside = () => process.env.KK_OWN_HOME === homedir()

/** False in the first run, which only starts the second and hands on its exit code. */
export function inOwnHome(file: string): boolean {
  if (inside()) return true
  const home = realpathSync(mkdtempSync(join(tmpdir(), NAME)))
  let exitCode: number | null
  try {
    const security = join(home, 'bin', 'security')
    mkdirSync(dirname(security))
    writeFileSync(security, `#!/bin/sh\necho ${KEY.toString('hex')}\n`)
    chmodSync(security, 0o755)
    exitCode = Bun.spawnSync([process.execPath, 'test', file], {
      stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, KK_OWN_HOME: home, HOME: home, PATH: `${dirname(security)}:${process.env.PATH}` },
    }).exitCode
  } finally { rmSync(home, { recursive: true, force: true }) }
  if (exitCode !== 0) process.exit(exitCode ?? 1) // null: it crashed
  return false
}

/** Selects a library for the next start, as someone who drops it onto the window would. */
export function chooseLibrary(library: string): void {
  if (!inside()) throw new Error('Not in a home of its own')
  const id = new Bun.CryptoHasher('sha256').update(readFileSync(library)).digest('hex')
  mkdirSync(dirname(emulatorBuildPath(id)), { recursive: true })
  copyFileSync(library, emulatorBuildPath(id))
  selectEmulatorBuild(id)
}
