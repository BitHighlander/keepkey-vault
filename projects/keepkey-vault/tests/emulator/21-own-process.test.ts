/**
 * The main window's emulator in its own process, on the real firmware library: make test-emu-process
 * Real emulator.ts, emulator-keychain.ts and hdwallet. Public test seeds, in a home of its own.
 */
import { dlopen, FFIType } from 'bun:ffi'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import * as core from '@keepkey/hdwallet-core'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import manifest from '../../emulator-bundle/manifest.json'
import * as processes from '../../src/bun/emulator-process'
import { chooseLibrary, inOwnHome, KEY } from './own-home'

const own = inOwnHome(import.meta.path)
if (own && process.env.KK_EMU_DYLIB) chooseLibrary(process.env.KK_EMU_DYLIB)

// The real start, except that a test may put another program in the child's place.
const { emulatorChildFile, spawnEmulator } = processes
let childFile: string | undefined
let child: ReturnType<typeof spawnEmulator>['child']
/** What comes with its "up", before anything else has its turn. */
let withUp: unknown
mock.module('../../src/bun/emulator-process', () => ({
  ...processes, emulatorChildFile: () => childFile ?? emulatorChildFile(),
  spawnEmulator: (file, library, on, env) => {
    const made = spawnEmulator(file, library, { ...on, message: message => { on.message(message); if (withUp && message.t === 'up') on.message(withUp) } }, env)
    child = made.child
    return made
  },
}) satisfies typeof processes)
const emu = await import('../../src/bun/emulator')
const { decrypt, encrypt, getFlashPath, holdsWallet, listFlashImages, lockFlash, saveMnemonic } = await import('../../src/bun/emulator-keychain')
const { EmulatorKeepKeyAdapter, writeDecision } = await import('../../src/bun/emulator-transport')

const SEED = 'all all all all all all all all all all all all'
const ADDRESS = '0x73d0385F4d8E00C5e6504C6030F47BF6212736A8'
const ETH = { addressNList: [0x8000002c, 0x8000003c, 0x80000000, 0, 0], showDisplay: false }
const GET_FEATURES = new Uint8Array(64)
GET_FEATURES.set([0x3f, 0x23, 0x23, 0, 55, 0, 0, 0, 0])

const { symbols: dyld } = dlopen('libSystem.B.dylib', {
  _dyld_image_count: { args: [], returns: FFIType.u32 }, _dyld_get_image_name: { args: [FFIType.u32], returns: FFIType.cstring },
})
const loaded = () => Array.from({ length: dyld._dyld_image_count() }, (_, n) => String(dyld._dyld_get_image_name(n)))
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(what: () => unknown, label: string, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (what()) return
  throw new Error(`Waited in vain for ${label}`)
}
async function connect() {
  const adapter = EmulatorKeepKeyAdapter.useKeyring(new core.Keyring())
  const wallet: any = await adapter.pairRawDevice(await adapter.getDevice(), true)
  wallet.transport.delegate.onButtonRequest = () => writeDecision(true)
  return wallet
}
const load = (wallet: any, label = 'test') => wallet.loadDevice({ mnemonic: SEED, pin: '', passphrase: false, skipChecksum: false, label })
const folder = dirname(getFlashPath())
const onDisk = (name: string) => decrypt(readFileSync(getFlashPath(name)), KEY)
/** Fails unless it started. */
async function start(name: string) {
  expect(await emu.initEmulator(name)).toMatchObject({ state: 'running', bridgeReady: true, error: undefined })
  expect(emu.getEmulatorInstance()).toBeGreaterThan(0)
}
let lost = 0
emu.onEmulatorLost(() => { lost++ })

afterEach(async () => { if (own) chmodSync(folder, 0o700); childFile = withUp = undefined; await emu.stopEmulator(); lost = 0 })

describe.skipIf(!own)('the emulator in its own process', () => {
  test('a wallet survives a stop, and no library is loaded into Desktop', async () => {
    await start('kept')
    expect(emu.getActiveFlashName()).toBe('kept')
    const library = readFileSync(emu.getLoadedEmulatorLibPath()!)
    const sha256 = new Bun.CryptoHasher('sha256').update(library).digest('hex')
    expect(emu.getLoadedEmulatorLibrarySha256()).toBe(sha256)
    expect(emu.emulatorReadsClearSignTestRoot()).toBe(library.includes('KK_CLEARSIGN_TEST_ROOT'))
    expect(emu.emulatorDeclaredClearSignRoot()).toBe(JSON.stringify(manifest).includes(sha256) ? 'production' : null)
    const wallet = await connect()
    await load(wallet, 'kept')
    expect(await wallet.ethGetAddress(ETH)).toBe(ADDRESS)
    expect(loaded()).toContain(process.execPath)
    expect(loaded().filter(image => image.includes('libkkemu'))).toEqual([])
    await Bun.sleep(600) // it has saved itself, and nothing has changed since
    rmSync(getFlashPath('kept')) // the last save writes it all the same
    const first = child.pid
    expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped', bridgeReady: false, error: undefined })
    expect(emu.getEmulatorInstance()).toBe(0)
    await until(() => !alive(first), 'the process to end')
    await start('kept')
    const again = await connect()
    expect(await again.getFeatures()).toMatchObject({ initialized: true, label: 'kept' })
    expect(await again.ethGetAddress(ETH)).toBe(ADDRESS)
  }, 60_000)

  test('a crash costs nothing that was done a second ago, and says so', async () => {
    await start('crash')
    const wallet = await connect()
    await load(wallet)
    const talk = setInterval(() => emu.emuWrite(GET_FEATURES, 0), 20) // it is never quiet
    await until(() => holdsWallet(onDisk('crash')), 'the next save', 1000).finally(() => clearInterval(talk))
    await Bun.sleep(50)
    emu.flushRingBuffers()
    const reading = wallet.transport.delegate.readChunk().catch((error: Error) => error)
    child.kill('SIGKILL')
    expect(await reading).toBeInstanceOf(Error)
    await until(() => lost, 'the notice')
    expect(emu.getEmulatorStatus()).toMatchObject({ state: 'error', bridgeReady: false, host: 'not loaded' })
    expect(emu.getEmulatorStatus().error).toContain('stopped working')
    expect(emu.emuWrite(GET_FEATURES, 0)).toBe(false)
    expect(emu.emuRead(0)).toBeNull()
    await start('crash')
    expect(await (await connect()).ethGetAddress(ETH)).toBe(ADDRESS)
    expect(lost).toBe(1)
  }, 60_000)

  test('a save that a crash cuts off fails', async () => {
    await start('cut')
    process.kill(child.pid, 'SIGSTOP')
    const saving = emu.saveEmulatorState()
    child.kill('SIGKILL')
    await expect(saving).rejects.toThrow('ended before its wallet was saved')
  }, 60_000)

  test('a Keychain that locks meanwhile keeps nothing from being saved', async () => {
    await start('locked')
    const security = join(homedir(), 'bin', 'security'), answers = readFileSync(security)
    writeFileSync(security, '#!/bin/sh\nexit 51\n')
    try {
      await load(await connect(), 'locked')
      await emu.saveEmulatorState()
      expect(holdsWallet(onDisk('locked'))).toBe(true)
      expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped', error: undefined })
      expect(await emu.initEmulator('locked')).toMatchObject({ state: 'error', error: expect.stringContaining('Keychain') })
    } finally { writeFileSync(security, answers) }
    await start('locked')
    expect((await (await connect()).getFeatures()).label).toBe('locked')
  }, 60_000)

  test('one that hangs is ended when it is told to stop, within the time the window gives a delete', async () => {
    await start('hangs')
    const pid = child.pid
    process.kill(pid, 'SIGSTOP')
    const began = Date.now()
    expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped' })
    expect(Date.now() - began).toBeLessThan(4000)
    await until(() => !alive(pid), 'the process to end')
    expect(lost).toBe(0)
    await start('hangs')
  }, 60_000)

  test('a deleted wallet does not come back', async () => {
    await start('gone')
    await load(await connect()) // the save this asks for is still to come
    await emu.stopEmulator()
    expect(emu.deleteFlash('gone')).toBe(true)
    await Bun.sleep(600)
    expect(existsSync(getFlashPath('gone'))).toBe(false)
  }, 60_000)

  test('a wallet that could not be written is written with the next save', async () => {
    await start('stuck')
    const blank = onDisk('stuck')
    const wallet = await connect()
    chmodSync(folder, 0o500)
    await load(wallet)
    expect(await wallet.ethGetAddress(ETH)).toBe(ADDRESS)
    await expect(emu.saveEmulatorState()).rejects.toThrow('EACCES')
    expect(onDisk('stuck').equals(blank)).toBe(true)
    chmodSync(folder, 0o700)
    await emu.saveEmulatorState() // nothing has changed since: the image that was kept is written
    expect(onDisk('stuck').equals(blank)).toBe(false)
    const before = onDisk('stuck')
    chmodSync(folder, 0o500)
    await wallet.wipe()
    await Bun.sleep(1000) // long quiet
    expect(onDisk('stuck').equals(before)).toBe(true)
    chmodSync(folder, 0o700)
    for (let n = 0; n < 100 && onDisk('stuck').equals(before); n++) await Bun.sleep(20)
    expect(holdsWallet(onDisk('stuck'))).toBe(false) // written, though nobody asked
  }, 60_000)

  test('a last save that fails is said, and made up for by the next stop or start', async () => {
    for (const next of [emu.stopEmulator, () => emu.initEmulator('unwritable')]) {
      await start('unwritable')
      const wallet = await connect()
      if ((await wallet.getFeatures()).initialized) await wallet.wipe()
      await emu.saveEmulatorState()
      const blank = onDisk('unwritable')
      chmodSync(folder, 0o500)
      await load(wallet)
      const said = { state: 'error', error: expect.stringContaining('could not be saved') }
      expect(await emu.stopEmulator()).toMatchObject(said)
      expect(await next()).toMatchObject(said) // still not
      expect(onDisk('unwritable').equals(blank)).toBe(true)
      chmodSync(folder, 0o700)
      expect(await next()).toMatchObject({ error: undefined })
      expect(holdsWallet(onDisk('unwritable'))).toBe(true)
      await emu.stopEmulator()
    }
    await start('unwritable')
    const wallet = await connect()
    expect(await wallet.ethGetAddress(ETH)).toBe(ADDRESS)
    chmodSync(folder, 0o500)
    await wallet.wipe()
    await emu.stopEmulator()
    chmodSync(folder, 0o700)
    emu.deleteFlash('unwritable') // and with it what could not be written
    expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped', error: undefined })
    expect(existsSync(getFlashPath('unwritable'))).toBe(false)
  }, 60_000)

  test('a wallet its firmware cannot read is left alone', async () => {
    await start('old')
    const wallet = await connect()
    expect(holdsWallet(onDisk('old'))).toBe(false)
    await load(wallet)
    await emu.saveEmulatorState()
    expect(holdsWallet(onDisk('old'))).toBe(true)
    await wallet.wipe()
    await emu.saveEmulatorState()
    expect(holdsWallet(onDisk('old'))).toBe(false)
    await load(wallet)
    await emu.stopEmulator()

    // Format 18 was given up: firmware blanks such a record, as older firmware does with a newer one.
    const image = onDisk('old')
    const [record] = [0x4000, 0x8000, 0xc000].filter(at => image.toString('latin1', at, at + 4) === 'stor')
    image.writeUInt32LE(18, record + 44)
    writeFileSync(getFlashPath('old'), encrypt(image, KEY))
    expect(await emu.initEmulator('old')).toMatchObject({ state: 'error', error: expect.stringContaining('cannot read the wallet "old"') })
    await Bun.sleep(400)
    expect(onDisk('old').equals(image)).toBe(true)

    saveMnemonic('old', SEED) // the engine can load it again now, so it may start; the old image is kept
    for (const kind of ['.replaced', '']) { // unless the disk is full
      mkdirSync(`${getFlashPath('old')}${kind}.new`)
      expect(await emu.initEmulator('old')).toMatchObject({ state: 'error', error: expect.stringContaining('EISDIR') })
      expect(listFlashImages()).toContain('old')
      expect(onDisk('old').equals(image)).toBe(true)
      rmSync(`${getFlashPath('old')}${kind}.new`, { recursive: true })
    }
    await start('old')
    expect((await (await connect()).getFeatures()).initialized).toBe(false)
    expect(decrypt(readFileSync(`${getFlashPath('old')}.replaced`), KEY).equals(image)).toBe(true)
  }, 60_000)

  test('two Desktops never run the same wallet', async () => {
    await start('shared')
    expect(() => lockFlash('shared')).toThrow('another KeepKey Desktop')
    await emu.stopEmulator()
    const other = lockFlash('shared')
    expect(await emu.initEmulator('shared')).toMatchObject({ state: 'error', error: expect.stringContaining('another KeepKey Desktop') })
    saveMnemonic('shared', SEED)
    const files = readdirSync(folder)
    expect(() => emu.deleteFlash('shared')).toThrow('another KeepKey Desktop') // nor does one delete it under the other
    expect(readdirSync(folder)).toEqual(files)
    other()
    await start('shared')
    await emu.stopEmulator()
    expect(emu.deleteFlash('shared')).toBe(true)
    expect(readdirSync(folder).filter(file => file.startsWith('shared.'))).toEqual([])
    expect(emu.deleteFlash('shared')).toBe(false)
  }, 60_000)

  test('a stop that comes while it is started again ends that too', async () => {
    await start('again')
    const before = child
    let between = 0
    const restarted = emu.restartEmulator('again', () => { between++ })
    expect(emu.getEmulatorInstance()).toBe(0) // at once
    const stopped = emu.stopEmulator()
    await restarted
    expect(await stopped).toMatchObject({ state: 'stopped', error: undefined })
    await Bun.sleep(100)
    expect(emu.getEmulatorStatus().state).toBe('stopped')
    expect(between).toBe(1)
    expect(child).not.toBe(before)
    // Its last changes come first: nothing happens to a wallet that still has to be written.
    await start('again')
    await load(await connect())
    chmodSync(folder, 0o500)
    expect(await emu.restartEmulator('again', () => { between++ })).toMatchObject({ state: 'error', error: expect.stringContaining('could not be saved') })
    expect(between).toBe(1)
    chmodSync(folder, 0o700)
    expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped' })
    expect(holdsWallet(onDisk('again'))).toBe(true)
  }, 60_000)

  test('a page on the screen holds up neither a save nor a stop', async () => {
    await start('page')
    const wallet = await connect()
    await load(wallet, 'before')
    const shown = Promise.withResolvers<void>()
    wallet.transport.delegate.onButtonRequest = shown.resolve // nobody presses
    const page = wallet.ethGetAddress({ ...ETH, showDisplay: true }).catch((error: Error) => error)
    await shown.promise
    const began = Date.now()
    await emu.saveEmulatorState()
    expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped', error: undefined })
    expect(Date.now() - began).toBeLessThan(1500)
    expect(await page).toBeInstanceOf(Error)
    await start('page')
    expect(await (await connect()).getFeatures()).toMatchObject({ initialized: true, label: 'before' })
  }, 60_000)

  test('a new connection hears nothing that was said before it', async () => {
    await start('flush')
    emu.emuWrite(GET_FEATURES, 0)
    await until(() => emu.emuRead(0), 'an answer')
    await Bun.sleep(50) // the rest of it is here now
    emu.flushRingBuffers()
    expect(emu.emuRead(0)).toBeNull()
    emu.emuWrite(GET_FEATURES, 0)
    Bun.sleepSync(200) // this answer is in the pipe, and Desktop has not looked yet
    emu.flushRingBuffers()
    const wallet = await connect()
    expect((await wallet.getFeatures()).initialized).toBe(false)
    await Bun.sleep(50)
    expect(emu.emuRead(0)).toBeNull()
  }, 60_000)

  test('starts and stops asked for at once run one after the other', async () => {
    const [first, again, other] = await Promise.all([emu.initEmulator('one'), emu.initEmulator('one'), emu.initEmulator('two')])
    expect([first.state, again.state]).toEqual(['running', 'running'])
    // Never "running" for a wallet that is not: whoever asked would load or wipe the wrong one.
    expect(other).toMatchObject({ state: 'error', error: expect.stringContaining('"one"') })
    expect(emu.getEmulatorStatus()).toMatchObject({ state: 'running', error: undefined })
    expect(emu.getActiveFlashName()).toBe('one')
    const boot = emu.getEmulatorInstance()
    void emu.stopEmulator()
    expect(emu.getEmulatorInstance()).toBe(0) // at once: every connection ends now
    await emu.initEmulator('two')
    expect(emu.getEmulatorStatus().state).toBe('running')
    expect(emu.getActiveFlashName()).toBe('two')
    expect(emu.getEmulatorInstance()).toBeGreaterThan(boot)
    await emu.stopEmulator()
    void emu.initEmulator('one') // told to stop before it has started
    await emu.stopEmulator()
    expect(emu.getEmulatorStatus().state).toBe('stopped')
    expect(emu.getEmulatorInstance()).toBe(0)
  }, 60_000)

  test('a stop ends one that hangs as it starts', async () => {
    childFile = join(homedir(), 'silent.ts')
    writeFileSync(childFile, `process.on('message', () => {})`)
    const before = child
    const starting = emu.initEmulator('kept')
    await until(() => child !== before, 'the process')
    const { pid } = child
    await Bun.sleep(200)
    const began = Date.now()
    expect(await emu.stopEmulator()).toMatchObject({ state: 'stopped', error: undefined })
    expect(Date.now() - began).toBeLessThan(500)
    expect(await starting).toMatchObject({ state: 'error', error: expect.stringContaining('told to stop') })
    await until(() => !alive(pid), 'the process to end')
    expect(lost).toBe(0)
  }, 60_000)

  test('every page is played back, whole', async () => {
    await start('pages')
    const wallet = await connect()
    emu.emuPopFrames()
    const frames: Uint8Array[] = []
    const look = setInterval(() => frames.push(...emu.emuPopFrames()), 20)
    await load(wallet)
    await wallet.ethGetAddress({ ...ETH, showDisplay: true })
    clearInterval(look)
    expect(frames.length).toBeGreaterThan(2)
    expect(frames.every(frame => frame.length === 2048)).toBe(true)
    expect(new Set(frames.map(frame => Buffer.from(frame).toString('base64'))).size).toBeGreaterThan(2)
  }, 60_000)

  test('one that talks nonsense, or does not start, ends alone', async () => {
    const says = (program: string) => { childFile = join(homedir(), 'nonsense.ts'); writeFileSync(childFile, program) }
    const answers = (then: string) => `process.on('message', m => { if (m.t === 'boot') process.send({ t: 'up' }); ${then} })`
    for (const [message, why] of [
      [`{ t: 'read', iface: 0, data: new Uint8Array(65) }`, 'wrong size'], [`{ t: 'read', iface: 2, data: new Uint8Array(64) }`, 'does not exist'],
      [`{ t: 'read', iface: 0, data: new Uint8Array(new ArrayBuffer(1 << 20), 0, 64) }`, 'wrong size'], [`{ t: 'error', message: globalThis.deep }`, 'It failed.'],
      [`{ t: 'screen', data: 'x' }`, 'wrong size'], [`{ t: 'flash', data: new Uint8Array(9) }`, 'wrong size'],
      [`{ t: 'flash', data: new Uint8Array(${1 << 20}) }`, 'nobody asked'], [`{ t: 'flash', data: new Uint8Array(${1 << 20}), last: true }`, 'nobody asked'], [`null`, ''],
    ]) {
      const saved = onDisk('kept')
      // As text, this list has 67 million elements.
      says(`globalThis.deep = []; for (let n = 0; n < 26; n++) globalThis.deep = [deep, deep]; ${answers(`if (m.t === 'write') process.send(${message})`)}`)
      await start('kept')
      const { pid } = child
      emu.emuWrite(GET_FEATURES, 0)
      await until(() => lost, `the end after ${message}`)
      expect(emu.getEmulatorStatus()).toMatchObject({ state: 'error', error: expect.stringContaining(why) })
      await until(() => !alive(pid), 'the process to end')
      expect(onDisk('kept').equals(saved)).toBe(true)
      lost = 0
    }
    says(`process.on('message', () => { while (process.send({ t: 'read', iface: 0, data: new Uint8Array(64) }) && ++globalThis.n !== 9000) {} }); globalThis.n = 0`)
    expect(await emu.initEmulator('kept')).toMatchObject({ state: 'error', error: expect.stringContaining('more than anyone') })
    says(answers(''))
    withUp = { t: 'error', message: 'and then it failed' }
    expect(await emu.initEmulator('kept')).toMatchObject({ state: 'error', error: expect.stringContaining('ended as it started') })
    says('process.exit(3)')
    expect(await emu.initEmulator('kept')).toMatchObject({ state: 'error', error: expect.stringContaining('(3)') })
    expect(emu.getEmulatorInstance()).toBe(0)
    expect(lost).toBe(0) // whoever asked for the start has the answer already
  }, 60_000)
})
