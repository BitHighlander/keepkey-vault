/**
 * An emulator's process alone: it starts, answers, hands over its wallet and ends with Desktop.
 * No wallet files, key store or lock, so it runs on Windows too: build.yml runs it there on the
 * built app (KK_EMU_APP=<its Resources/app>), with that app's own Bun.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { emulatorChildFile, FLASH_SIZE, spawnEmulator } from '../../src/bun/emulator-process'

const app = process.env.KK_EMU_APP
const childFile = app ? join(app, 'emulator', 'child.ts') : emulatorChildFile()
const library = process.env.KK_EMU_DYLIB || join(app ? join(app, 'emulator') : join(import.meta.dir, '../../emulator-bundle'), process.platform === 'win32' ? 'libkkemu.dll' : 'libkkemu.dylib')

test('it starts on this system, answers, hands over its wallet and ends with Desktop', async () => {
  const heard: any[] = []
  const over = Promise.withResolvers<string>()
  const { child } = spawnEmulator(childFile, library, { message: message => heard.push(message), exit: over.resolve })
  const hear = async (what: string) => {
    for (let n = 0; n < 1000; n++) {
      const found = heard.find(message => message.t === what)
      if (found) return found
      const failed = heard.find(message => message.t === 'error')
      if (failed) throw new Error(failed.message)
      await Bun.sleep(20)
    }
    throw new Error(`It never said "${what}"`)
  }
  try {
    child.send({ t: 'boot', library, sha256: new Bun.CryptoHasher('sha256').update(readFileSync(library)).digest('hex'), flash: new Uint8Array(FLASH_SIZE).fill(0xff) })
    await hear('up')
    const initialize = new Uint8Array(64)
    initialize.set([0x3f, 0x23, 0x23]) // message 0 without a body
    child.send({ t: 'write', iface: 0, data: initialize })
    expect([...(await hear('read')).data.slice(0, 5)]).toEqual([0x3f, 0x23, 0x23, 0, 17]) // Features
    child.send({ t: 'stop' })
    expect((await hear('flash')).data).toHaveLength(FLASH_SIZE)
    child.disconnect() // Desktop is gone
    expect(await over.promise).toBe('0')
  } finally { child.kill() }
}, 60_000)
