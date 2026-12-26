/**
 * Nothing that goes wrong costs a wallet: make test-emu-process
 * The real engine, session, wallet files and app database on the real firmware library, in a
 * home of their own. Public test seeds. Only Electrobun's window and the USB libraries are stand-ins.
 */
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as processes from '../../src/bun/emulator-process'
import { clearSelectedEmulatorBuild, clearSelectedEmulatorWallet, selectedEmulatorBuild, selectedEmulatorWallet, selectEmulatorBuild } from '../../src/bun/emulator-library'
import { chooseLibrary, inOwnHome, KEY } from './own-home'

const own = inOwnHome(import.meta.path)
if (own && process.env.KK_EMU_DYLIB) chooseLibrary(process.env.KK_EMU_DYLIB)
const userData = join(homedir(), 'app')
if (own) mkdirSync(userData)
class Window { webview = { executeJavascript() {}, loadHTML() {} }; on() {} focus() {} close() {} }
const Utils = { paths: { userData } }
mock.module('electrobun/main', () => ({ BrowserWindow: Window, BrowserView: { defineRPC: () => ({}) }, Utils }))
mock.module('electrobun/bun', () => ({ BrowserWindow: Window, BrowserView: { defineRPC: () => ({}) }, Utils }))
mock.module('electrobun/main/utils', () => Utils)
mock.module('@keepkey/hdwallet-keepkey-nodehid', () => ({ HIDKeepKeyAdapter: { useKeyring: () => ({}) } }))
mock.module('@keepkey/hdwallet-keepkey-nodewebusb', () => ({ NodeWebUSBKeepKeyAdapter: { useKeyring: () => ({}) } }))
mock.module('usb', () => ({ usb: new EventEmitter() }))
const { spawnEmulator } = processes
let child: ReturnType<typeof spawnEmulator>['child']
mock.module('../../src/bun/emulator-process', () => ({
  ...processes, spawnEmulator: (...args: Parameters<typeof spawnEmulator>) => { const made = spawnEmulator(...args); child = made.child; return made },
}))
const emu = await import('../../src/bun/emulator')
const keychain = await import('../../src/bun/emulator-keychain')
const session = await import('../../src/bun/emulator-session')
const { emuGatedConfirm } = await import('../../src/bun/emulator-window')
const { EngineController } = await import('../../src/bun/engine-controller')
const db = await import('../../src/bun/db')

const OLD = 'all all all all all all all all all all all all'
const NEW = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const OLD_ADDRESS = '0x73d0385F4d8E00C5e6504C6030F47BF6212736A8', NEW_ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const real = { log: console.log, warn: console.warn, error: console.error }
if (own && !process.env.KK_TEST_VERBOSE) console.log = console.warn = console.error = () => {}
afterAll(() => { Object.assign(console, real) })

const engine: any = own && new EngineController()
const states: string[] = []
let whenLost: (() => void) | undefined
if (own) {
  db.initDb()
  engine.on('state-change', (state: any) => states.push(state.state))
  emu.onEmulatorLost(() => { engine.disconnectEmulator(); whenLost?.() })
}
/** The words on the emulator's window. They go with it, unacknowledged, as in emulator-window.ts. */
let words: ReturnType<typeof Promise.withResolvers<void>> | undefined
const showWords = () => (words = Promise.withResolvers<void>()).promise
const deps = {
  ...emu, openWindow() {}, closeWindow() { words?.reject(new Error('window closed')); words = undefined },
  listFlashImages: keychain.listFlashImages, library: emu.getRuntimeLibrary, builds: () => [] as Array<{ id: string }>,
  connectEmulator: () => engine.connectEmulator(true), disconnectEmulator: () => engine.disconnectEmulator(),
  engine, emulator: emu, db, confirm: (operation: () => Promise<unknown>) => emuGatedConfirm(operation, engine.emuDelegate, { interactive: false }),
}
/** As index.ts does it. */
const remove = (name: string, stopIfRunning = true) => session.deleteEmulatorWallet({
  isRunning: running => session.currentWallet(emu) === running, prepare: async () => {}, stopRunning: () => session.stopEmulatorWallet(deps),
  erase: gone => { emu.deleteFlash(gone); db.deleteEmulatorWalletMeta(gone); if (selectedEmulatorWallet() === gone) clearSelectedEmulatorWallet() },
}, { name, stopIfRunning })
/** For the wallet that is running, whatever it holds. */
const seed = (mnemonic = NEW, more = {}) => ({ mnemonic, replaces: emu.getActiveFlashName(), ...more })
const address = () => engine.wallet.ethGetAddress({ addressNList: [0x8000002c, 0x8000003c, 0x80000000, 0, 0], showDisplay: false })
const folder = join(homedir(), '.keepkey', 'emulator')
/** By their own names, whatever the code works on: what is there after a power cut. */
const files = (name: string) => ['.enc', '.mnemonic.enc'].map(ending => existsSync(join(folder, name + ending)) ? readFileSync(join(folder, name + ending), 'base64') : null)
const traces = (name: string) => readdirSync(folder).filter(file => file.startsWith(`${name}.`)).sort()
const opened = (file: string) => keychain.decrypt(readFileSync(join(folder, file)), KEY)
const onDisk = (name: string) => opened(`${name}.enc`)
/** Where an image says which format its wallet has (storage.c). */
const format = (image: Buffer) => [0x4000, 0x8000, 0xc000].find(at => image.toString('latin1', at, at + 4) === 'stor')! + 44
/** A wallet whose record says that it has another format, as after other firmware. */
function madeBy(name: string, number: number): Buffer {
  const image = onDisk(name)
  image.writeUInt32LE(number, format(image))
  writeFileSync(join(folder, `${name}.enc`), keychain.encrypt(image, KEY))
  return image
}
/** A full disk: files can be renamed and removed, but nothing new can be written. */
const written = (name: string) => ['.enc', '.mnemonic.enc'].flatMap(ending => ['', '.next', '.replaced'].map(kind => join(folder, `${name}${ending}${kind}.new`)))
const fill = (name: string) => { for (const file of written(name)) mkdirSync(file, { recursive: true }) }
const free = (name: string) => { for (const file of written(name)) rmSync(file, { recursive: true, force: true }) }
async function until(what: () => unknown, label: string) {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise(setImmediate)) if (what()) return
  throw new Error(`Waited in vain for ${label}`)
}
const known = (name: string) => { const { updatedAt, ...row } = db.getAllEmulatorWalletMeta().find(wallet => wallet.name === name) ?? { updatedAt: 0 }; return row }
/** A running wallet with the old seed. Its phrase is saved, as after an import, or not, as after a setup on the device. */
async function wallet(name: string, phrase = true) {
  await session.startEmulatorWallet(deps, { name })
  await session.loadEmulatorSeed(deps, seed(OLD, { label: 'my savings' }))
  if (!phrase) keychain.deleteMnemonic(name)
  expect(await address()).toBe(OLD_ADDRESS)
  await emu.saveEmulatorState()
  states.length = 0
  return { image: onDisk(name), row: known(name), boot: emu.getEmulatorInstance() }
}
/** Runs again as it was. */
async function expectAsBefore(name: string, before: Awaited<ReturnType<typeof wallet>>, phrase = true) {
  expect(emu.getEmulatorStatus()).toMatchObject({ state: 'running', error: undefined })
  expect(engine.getDeviceState()).toMatchObject({ state: 'ready', label: 'my savings' })
  expect(await address()).toBe(OLD_ADDRESS)
  expect(keychain.loadMnemonic(name)).toBe(phrase ? OLD : null)
  expect(known(name)).toEqual(before.row)
}
afterEach(async () => { if (own) await session.stopEmulatorWallet(deps) })

describe.skipIf(!own)('a wallet survives', () => {
  test('an import replaces a wallet with or without a saved phrase, and the setup wizard never flashes up', async () => {
    for (const phrase of [true, false]) {
      await wallet('import', phrase)
      await session.loadEmulatorSeed(deps, seed(`  ${NEW.toUpperCase().replace(' ', '\n  ')} `, { label: 'new one' }))
      expect(await address()).toBe(NEW_ADDRESS)
      expect(keychain.loadMnemonic('import')).toBe(NEW)
      expect(known('import')).toMatchObject({ label: 'new one' })
      expect(states).not.toContain('needs_init')
      await session.stopEmulatorWallet(deps)
      await session.startEmulatorWallet(deps, { name: 'import' })
      expect(await address()).toBe(NEW_ADDRESS)
      expect(engine.getDeviceState().label).toBe('new one')
    }
  }, 60_000)

  test('a mistyped phrase, before anything is touched', async () => {
    const before = await wallet('typo', false)
    for (const typo of [NEW.replace('about', 'abuot'), NEW.replace('about', 'abandon'), 'abandon', '']) {
      await expect(session.loadEmulatorSeed(deps, seed(typo))).rejects.toThrow('not a valid recovery phrase')
    }
    expect(emu.getEmulatorInstance()).toBe(before.boot)
    expect(onDisk('typo').equals(before.image)).toBe(true)
    await expectAsBefore('typo', before, false)
  }, 60_000)

  test('whoever did not mean it: a seed replaces only the wallet that was named, and no wipe comes between', async () => {
    const before = await wallet('meant')
    await expect(session.loadEmulatorSeed(deps, { mnemonic: NEW })).rejects.toThrow('"meant" holds a wallet already')
    await expect(session.loadEmulatorSeed(deps, { mnemonic: NEW, replaces: 'other' })).rejects.toThrow('"other" is not the wallet that is running')
    expect(emu.getEmulatorInstance()).toBe(before.boot)
    expect(onDisk('meant').equals(before.image)).toBe(true)
    const loading = session.loadEmulatorSeed(deps, seed(), showWords).catch(error => error)
    await until(() => words, 'the words')
    expect(session.refuseWhileSeedLoads).toThrow('Confirm its words')
    await engine.wipeDevice(deps.confirm) // not even one that gets past that
    words!.resolve()
    expect((await loading).message).toContain('was wiped from "meant" before it counted')
    session.refuseWhileSeedLoads()
    await expectAsBefore('meant', before)
    await session.startEmulatorWallet(deps, { name: 'empty' })
    await session.loadEmulatorSeed(deps, { mnemonic: NEW }) // the setup wizard's
    expect(await address()).toBe(NEW_ADDRESS)
  }, 60_000)

  test('an import that fails at any step', async () => {
    for (const phrase of [true, false]) for (const step of ['wipe', 'loadDevice', 'check', 'words']) {
      const before = await wallet('fails', phrase)
      const { wipeDevice, loadDevice } = engine
      const crash = async () => { child.kill('SIGKILL'); await Bun.sleep(50) }
      // The wipe itself works, and the emulator ends right after it. A load is refused, as by firmware that knows better.
      if (step === 'wipe') engine.wipeDevice = (confirm: any) => wipeDevice.call(engine, (wipe: any) => confirm(async () => { await wipe(); await crash() }))
      if (step === 'loadDevice') { engine.wipeDevice = async () => {}; engine.loadDevice = async () => { throw new Error('refused') }; engine.getCachedFeaturesSnapshot = () => ({ initialized: false }) }
      if (step === 'check') engine.getEmulatorMnemonic = async () => OLD
      const failed = session.loadEmulatorSeed(deps, seed(), step === 'words' ? async () => { throw new Error('not acknowledged') } : undefined)
      await expect(failed).rejects.toThrow({ wipe: 'stopped working', loadDevice: 'refused', check: 'another recovery phrase', words: 'not acknowledged' }[step]!)
      for (const changed of ['wipeDevice', 'loadDevice', 'getCachedFeaturesSnapshot', 'getEmulatorMnemonic']) delete engine[changed]
      await expectAsBefore('fails', before, phrase)
    }
  }, 90_000)

  test('an import that fails when its last save does too', async () => {
    const before = await wallet('twice')
    const stopEmulator = async () => { const status = await emu.stopEmulator(); chmodSync(folder, 0o700); return status }
    let failed = ''
    await expect(session.loadEmulatorSeed({ ...deps, stopEmulator }, seed(), async () => {
      failed = engine.getCachedFeaturesSnapshot().deviceId
      db.saveDeviceSnapshot(failed, 'the new one', '7.17.0', '{}') // as index.ts does once it is ready
      chmodSync(folder, 0o500)
      await deps.confirm(() => engine.applySettings({ label: 'never saved', skipRefresh: true }))
    })).rejects.toThrow('EACCES')
    await expectAsBefore('twice', before)
    expect(failed).not.toBe(before.row.deviceId!)
    expect(db.getDeviceSnapshotById(failed)).toBeNull()
  }, 60_000)

  test('firmware that is too old for it', async () => {
    for (const phrase of [true, false]) {
      const before = await wallet('newer', phrase)
      await session.stopEmulatorWallet(deps)
      const made = before.image.readUInt32LE(format(before.image))
      const image = madeBy('newer', 99) // it says that it has no wallet, and would refuse to take one
      const shown: string[] = []
      const note = () => shown.push(engine.getDeviceState().state)
      engine.on('state-change', note)
      await expect(session.startEmulatorWallet(deps, { name: 'newer' })).rejects.toThrow('cannot read the wallet "newer"')
      engine.off('state-change', note)
      expect(emu.getEmulatorStatus().state).toBe('stopped')
      expect(engine.getDeviceState()).toMatchObject({ state: 'disconnected', error: null })
      expect(shown).not.toContain('error') // that screen speaks of a KeepKey to plug in again
      expect(onDisk('newer').equals(image)).toBe(true)
      madeBy('newer', made)
      await session.startEmulatorWallet(deps, { name: 'newer' })
      await expectAsBefore('newer', before, phrase)
    }
  }, 60_000)

  test('firmware that is newer though nobody chose it for this wallet, and fails', async () => {
    const before = await wallet('updated', false)
    await session.stopEmulatorWallet(deps)
    const image = madeBy('updated', 17) // every firmware rewrites this one as it opens it
    const connectEmulator = async () => { await deps.connectEmulator(); await emu.saveEmulatorState(); throw new Error('the new firmware failed') }
    await expect(session.startEmulatorWallet({ ...deps, connectEmulator }, { name: 'updated' })).rejects.toThrow('the new firmware failed')
    expect(onDisk('updated').equals(image)).toBe(true) // older firmware still reads it
    const initEmulator = async (name: string) => { const status = await emu.initEmulator(name); void session.stopEmulatorWallet(deps); return status }
    await expect(session.startEmulatorWallet({ ...deps, initEmulator }, { name: 'updated' })).rejects.toThrow('was stopped')
    expect(onDisk('updated').equals(image)).toBe(true)
    engine.probeBtcXpub = async () => { throw new Error('no key') }
    await expect(session.startEmulatorWallet(deps, { name: 'updated' }).finally(() => { delete engine.probeBtcXpub })).rejects.toThrow('cannot use its keys: no key')
    expect(onDisk('updated').equals(image)).toBe(true)
    fill('updated') // no room for a copy, but then nothing is written over it either
    await session.startEmulatorWallet(deps, { name: 'updated' })
    await expectAsBefore('updated', before, false)
    expect(onDisk('updated').equals(image)).toBe(true)
    free('updated')
    await session.stopEmulatorWallet(deps)
    const now = onDisk('updated')
    expect(now.readUInt32LE(format(now))).toBe(before.image.readUInt32LE(format(before.image)))
  }, 60_000)

  test('and so does that of a KeepKey plugged in meanwhile', async () => {
    const before = await wallet('plugged')
    db.saveDeviceSnapshot('KEEPKEY', 'my KeepKey', '7.14.2', '{}')
    const sent: string[] = []
    const confirm = (operation: () => Promise<unknown>) => { engine.activeTransport = 'webusb'; engine.cachedFeatures = { deviceId: 'KEEPKEY' }; return operation() }
    engine.wallet.wipe = async () => { sent.push('wipe') }
    await expect(session.loadEmulatorSeed({ ...deps, confirm }, seed())).rejects.toThrow('not running "plugged" any more')
    await expectAsBefore('plugged', before)
    await session.startEmulatorWallet(deps, { name: 'blank' })
    engine.loadDevice = async () => { sent.push('load') }
    await expect(session.loadEmulatorSeed({ ...deps, confirm }, seed())).rejects.toThrow('not running "blank" any more')
    delete engine.loadDevice
    expect(sent).toEqual([])
    expect(keychain.loadMnemonic('blank')).toBeNull()
    expect(db.getDeviceSnapshotById('KEEPKEY')).toMatchObject({ label: 'my KeepKey' })
  }, 60_000)

  test('whatever ends Desktop or the Mac: its files change only once the new words are acknowledged', async () => {
    for (const phrase of [true, false]) {
      await wallet('quit', phrase)
      const before = files('quit')
      const seen: unknown[] = []
      const look = setInterval(() => seen.push(files('quit')), 5)
      const loading = session.loadEmulatorSeed(deps, seed(), showWords)
      await until(() => words, 'the words')
      clearInterval(look)
      expect(await address()).toBe(NEW_ADDRESS)
      expect(seen.length).toBeGreaterThan(10)
      for (const moment of [...seen, files('quit')]) expect(moment).toEqual(before)
      words!.resolve()
      await loading
      expect(keychain.holdsWallet(onDisk('quit'))).toBe(true)
      expect(opened('quit.mnemonic.enc').toString()).toBe(NEW)
      expect(traces('quit')).toEqual(['quit.enc', 'quit.lock', 'quit.mnemonic.enc'])
      await session.stopEmulatorWallet(deps)
      await session.startEmulatorWallet(deps, { name: 'quit' })
      expect(await address()).toBe(NEW_ADDRESS)
    }
  }, 60_000)

  test('a stop while the new words are on the screen, and stays stopped', async () => {
    const before = await wallet('words')
    const own = files('words')
    const loading = session.loadEmulatorSeed(deps, seed(), showWords).catch(error => error.message)
    await until(() => words, 'the words')
    await session.stopEmulatorWallet(deps)
    expect(files('words')).toEqual(own) // a quit goes on from here
    expect(await loading).toBe('window closed')
    expect(emu.getEmulatorStatus().state).toBe('stopped')
    expect(known('words')).toEqual(before.row) // the list on the start screen
    // Someone may have written them down already.
    expect(opened('words.mnemonic.enc.next').toString()).toBe(NEW)
    expect(keychain.holdsWallet(opened('words.enc.next'))).toBe(true)
    await session.startEmulatorWallet(deps, { name: 'words' })
    await expectAsBefore('words', before)
  }, 60_000)

  test('a crash just as the new words are acknowledged', async () => {
    const before = await wallet('acknowledged')
    const loading = session.loadEmulatorSeed(deps, seed(), showWords)
    await until(() => words, 'the words')
    whenLost = () => { whenLost = undefined; words!.resolve() }
    child.kill('SIGKILL')
    await expect(loading).rejects.toThrow('stopped working')
    await expectAsBefore('acknowledged', before)
  }, 60_000)

  test('another wallet that is chosen, or a second new seed, before the first is done', async () => {
    await wallet('chosen')
    for (const moment of ['wiped', 'words', 'crashed']) {
      const before = await wallet('left', moment === 'words')
      let wiped = false
      const confirm = (operation: () => Promise<unknown>) => deps.confirm(operation).finally(() => { wiped = true })
      const slowWords = () => showWords().catch(async error => { await Bun.sleep(400); throw error }) // the next one must not be ended by this
      const loading = session.loadEmulatorSeed({ ...deps, confirm }, seed(), slowWords).catch(error => error)
      await until(() => moment === 'wiped' ? wiped : words, moment)
      await expect(session.loadEmulatorSeed(deps, seed())).rejects.toThrow(/"left" (is being replaced|any more)/)
      if (moment === 'crashed') {
        const lost = Promise.withResolvers<unknown>()
        whenLost = () => { whenLost = undefined; lost.resolve(session.startEmulatorWallet(deps, { name: 'chosen' })); deps.closeWindow() }
        child.kill('SIGKILL')
        await lost.promise
      } else await session.startEmulatorWallet(deps, { name: 'chosen' })
      expect(await loading).toBeInstanceOf(Error)
      await Bun.sleep(300)
      expect(emu.getEmulatorStatus().state).toBe('running')
      expect([emu.getActiveFlashName(), selectedEmulatorWallet()]).toEqual(['chosen', 'chosen'])
      expect(await address()).toBe(OLD_ADDRESS)
      await session.startEmulatorWallet(deps, { name: 'left' })
      await expectAsBefore('left', before, moment === 'words')
    }
  }, 60_000)

  test('but not its own deletion, which nothing undoes', async () => {
    for (const moment of ['wiped', 'words']) {
      await wallet('gone')
      let wiped = false
      const confirm = (operation: () => Promise<unknown>) => deps.confirm(operation).finally(() => { wiped = true })
      const loading = session.loadEmulatorSeed({ ...deps, confirm }, seed(), showWords).catch(error => error)
      await until(() => moment === 'words' ? words : wiped, moment)
      await expect(remove('gone', false)).rejects.toThrow('"gone" is running')
      await remove('gone')
      expect(await loading).toBeInstanceOf(Error)
      await Bun.sleep(300)
      expect(emu.getEmulatorStatus().state).toBe('stopped')
      expect(traces('gone')).toEqual([])
      expect(known('gone')).toEqual({} as any)
    }
    await wallet('gone')
    const loading = session.loadEmulatorSeed(deps, seed(), showWords).catch(error => error)
    await until(() => words, 'the words')
    const lost = Promise.withResolvers<unknown>()
    whenLost = () => { whenLost = undefined; words!.reject(new Error('window closed')); lost.resolve(remove('gone', false).catch(error => error.message)) }
    child.kill('SIGKILL')
    expect(await lost.promise).toContain('"gone" is running') // it is about to start again
    await loading
    expect(await address()).toBe(OLD_ADDRESS)
    chmodSync(folder, 0o500)
    await expect(remove('gone').finally(() => chmodSync(folder, 0o700))).rejects.toThrow('EACCES') // nobody may believe that its seed is gone
    expect(traces('gone')).toContain('gone.enc')
    expect(known('gone')).toMatchObject({ name: 'gone' })
    const phrase = join(folder, 'gone.mnemonic.enc')
    Bun.spawnSync(['chflags', 'uchg', phrase])
    await expect(remove('gone').finally(() => Bun.spawnSync(['chflags', 'nouchg', phrase]))).rejects.toThrow()
    expect(keychain.listFlashImages()).toContain('gone') // to be deleted again, and not a new wallet that comes up with the old phrase
    await remove('gone')
    expect(traces('gone')).toEqual([])
  }, 60_000)

  test('a disk that fills up at any step of an import', async () => {
    for (const step of ['before', 'wiped', 'loaded', 'words']) {
      const name = `full-${step}`
      const before = await wallet(name)
      const own = files(name)
      if (step === 'before') fill(name)
      const confirm = async (operation: () => Promise<unknown>) => { const answer = await deps.confirm(operation); if (step === 'wiped') fill(name); return answer }
      const connectEmulator = async () => { if (step === 'loaded') fill(name); await deps.connectEmulator() }
      const last = async () => { if (step === 'words') fill(name); await deps.confirm(() => engine.applySettings({ label: 'never saved', skipRefresh: true })) }
      await expect(session.loadEmulatorSeed({ ...deps, confirm, connectEmulator }, seed(), last)).rejects.toThrow('EISDIR')
      if (step === 'before') expect(emu.getEmulatorInstance()).toBe(before.boot)
      expect(files(name)).toEqual(own)
      free(name)
      await expectAsBefore(name, before)
    }
  }, 60_000)

  test('a new image that cannot take its place, and a list that cannot be written', async () => {
    const before = await wallet('fixed')
    const image = join(folder, 'fixed.enc')
    const flag = (flag: string) => expect(Bun.spawnSync(['chflags', flag, image]).exitCode).toBe(0)
    const full = () => { throw new Error('database or disk is full') }
    try {
      await expect(session.loadEmulatorSeed({ ...deps, db: { ...db, saveEmulatorWalletMeta: full } }, seed(), async () => flag('uchg'))).rejects.toThrow('EPERM')
    } finally { flag('nouchg') }
    expect(keychain.loadMnemonic('fixed')).toBe(OLD)
    db.saveEmulatorWalletMeta('fixed', before.row.label!, before.row.deviceId, before.row.firmwareVersion, before.row.channel)
    await expectAsBefore('fixed', before)
  }, 60_000)

  test('a change to other firmware that fails', async () => {
    const made = selectedEmulatorBuild()
    const back = () => made ? selectEmulatorBuild(made) : clearSelectedEmulatorBuild()
    const chosen = () => { try { return readFileSync(join(folder, 'builds', 'selected'), 'utf8').trim() } catch { return null } }
    if (!made) chooseLibrary(emu.getRuntimeLibrary().path!)
    const other = made ? null : selectedEmulatorBuild()
    back()
    for (const how of ['fails', 'stopped', 'works', 'works without a phrase']) {
      const phrase = !how.endsWith('phrase')
      const name = `moved-${how.replaceAll(' ', '-')}` // one that newer firmware has rewritten never goes back
      const before = await wallet(name, phrase)
      await expect(session.loadEmulatorSeed(deps, seed(), async () => { throw new Error('not acknowledged') })).rejects.toThrow('not acknowledged')
      const starts: unknown[] = []
      let rewritten = false
      const connectEmulator = async () => {
        await deps.connectEmulator()
        if (rewritten) return
        expect(chosen()).toBe(made) // it is only tried: the next Desktop would start the old one
        rewritten = true // as newer firmware does with a wallet of an older format, which then cannot read it any more
        await deps.confirm(() => engine.applySettings({ label: 'rewritten', skipRefresh: true }))
        await emu.saveEmulatorState()
        if (how === 'fails') throw new Error('the new firmware failed')
        if (how === 'stopped') await session.stopEmulatorWallet(deps)
      }
      const changed = session.activateEmulatorBuild({
        ...deps, connectEmulator, builds: () => [{ id: other! }], initEmulator: of => { starts.push(files(of)); return emu.initEmulator(of) },
      }, other)
      if (how.startsWith('works')) {
        await changed
        expect(selectedEmulatorBuild()).toBe(other)
        expect(traces(name)).not.toContain(`${name}.enc.next`)
        await deps.connectEmulator()
        expect(engine.getDeviceState()).toMatchObject({ state: 'ready', label: 'rewritten' })
        expect([await address(), keychain.loadMnemonic(name)]).toEqual([OLD_ADDRESS, phrase ? OLD : null])
        back()
      } else {
        await expect(changed).rejects.toThrow(how === 'fails' ? 'the new firmware failed' : 'was stopped')
        expect(selectedEmulatorBuild()).toBe(made)
        if (how === 'stopped') { starts.push(files(name)); await session.startEmulatorWallet(deps, { name }) }
        expect(starts[1]).toEqual(starts[0])
        await expectAsBefore(name, before)
      }
    }
  }, 60_000)

  test('a change to other firmware that fails, after a last save that failed too', async () => {
    const before = await wallet('late')
    chmodSync(folder, 0o500)
    await deps.confirm(() => engine.applySettings({ label: 'my savings', skipRefresh: true })).catch(() => {}) // a change to write
    await session.stopEmulatorWallet(deps)
    expect(emu.getEmulatorStatus()).toMatchObject({ state: 'error', error: expect.stringContaining('could not be saved') })
    expect(() => emu.replaceWallet('late')).toThrow('could not be saved')
    chmodSync(folder, 0o700)
    const old = files('late')
    const end = emu.replaceWallet('late')
    expect(files('late')).not.toEqual(old) // written now, to the wallet itself
    await end(false)
    await session.startEmulatorWallet(deps, { name: 'late' })
    await expectAsBefore('late', before)
  }, 60_000)

  test('another Desktop that is making a new seed for it', async () => {
    await wallet('both')
    await session.stopEmulatorWallet(deps)
    const release = keychain.lockFlash('both')
    writeFileSync(join(folder, 'both.enc.next'), 'its copy')
    expect(() => emu.replaceWallet('both')).toThrow('running in another KeepKey Desktop')
    expect(readFileSync(join(folder, 'both.enc.next'), 'utf8')).toBe('its copy')
    release()
  }, 60_000)

  test('a change that counts has everything in it that was done until then', async () => {
    await wallet('last')
    const end = emu.replaceWallet('last')
    fill('last')
    await expect(deps.confirm(() => engine.applySettings({ label: 'the last one', skipRefresh: true }))).rejects.toThrow('EISDIR')
    free('last')
    await end(true)
    expect(onDisk('last').includes('the last one')).toBe(true)
  }, 60_000)

  test('a saved phrase that cannot be read is not taken for none', async () => {
    await session.startEmulatorWallet(deps, { name: 'garbled' })
    await session.stopEmulatorWallet(deps)
    writeFileSync(join(folder, 'garbled.mnemonic.enc'), 'garbled')
    const as = files('garbled')
    await expect(session.startEmulatorWallet(deps, { name: 'garbled' })).rejects.toThrow('recovery phrase of "garbled" cannot be read')
    expect(emu.getEmulatorStatus().state).toBe('stopped')
    expect(files('garbled')[1]).toBe(as[1])
    await wallet('blanked')
    await session.stopEmulatorWallet(deps)
    madeBy('blanked', 18) // every firmware blanks this one, for the phrase to be loaded into
    writeFileSync(join(folder, 'blanked.mnemonic.enc'), 'garbled')
    const is = files('blanked')
    await expect(session.startEmulatorWallet(deps, { name: 'blanked' })).rejects.toThrow('cannot read the wallet "blanked"')
    expect(files('blanked')).toEqual(is)
  }, 60_000)

  test('a stop at any moment while the engine loads the saved phrase again', async () => {
    for (const moment of ['ends', 'starts again', 'cannot start again', 'is checked', 'crashes']) {
      const name = `reload-${moment.replaceAll(' ', '-')}`
      await wallet(name)
      await session.stopEmulatorWallet(deps)
      keychain.saveMnemonic(name, NEW) // its image holds another wallet than its phrase
      const first = child
      const starting = session.startEmulatorWallet(deps, { name }).catch(error => error)
      let stopped: Promise<unknown> | undefined
      if (['ends', 'starts again', 'cannot start again'].includes(moment)) {
        await until(() => child !== first && emu.getEmulatorInstance(), 'the start')
        const second = child
        await until(() => moment === 'ends' ? !emu.getEmulatorInstance() : child !== second, moment)
        if (moment === 'cannot start again') child.kill('SIGKILL'); else stopped = session.stopEmulatorWallet(deps)
      } else engine.probeBtcXpub = async function (_: number, label: string) {
        if (label !== 'post-reload verify') return 'another wallet'
        delete engine.probeBtcXpub
        const answer = engine.probeBtcXpub()
        if (moment === 'crashes') child.kill('SIGKILL'); else stopped = session.stopEmulatorWallet(deps)
        return answer
      }
      expect((await starting).message).toMatch({ crashes: /stopped working/, 'cannot start again': /closed by itself|ended as it started/ }[moment] ?? /was stopped/)
      await stopped
      await Bun.sleep(300)
      expect(emu.getEmulatorStatus().state).toBe('stopped')
      expect(engine.getDeviceState()).toMatchObject({ state: 'disconnected' })
      await session.startEmulatorWallet(deps, { name })
      expect(await address()).toBe(NEW_ADDRESS)
      expect(keychain.holdsWallet(opened(`${name}.enc.replaced`))).toBe(true)
    }
  }, 60_000)

  test('a stop or a crash at any moment of an import: it is the old wallet or the new one, whole', async () => {
    const ends = { stop: () => session.stopEmulatorWallet(deps), crash: async () => { child.kill('SIGKILL'); await Bun.sleep(100) } }
    for (const [how, end] of Object.entries(ends)) for (let ms = 0, late = false; !late; ms += 75) {
      const phrase = ms % 2 === 0
      const before = await wallet('moment', phrase)
      let over = false
      const loading = session.loadEmulatorSeed(deps, seed()).then(() => true, () => false).finally(() => { over = true })
      await Bun.sleep(ms)
      late = over
      const ended = end()
      const counts = await loading
      await ended
      if (how === 'stop') expect([emu.getEmulatorStatus().state, engine.getDeviceState().state]).toEqual(['stopped', 'disconnected'])
      if (emu.getEmulatorStatus().state !== 'running') await session.startEmulatorWallet(deps, { name: 'moment' })
      if (counts) expect([await address(), keychain.loadMnemonic('moment')]).toEqual([NEW_ADDRESS, NEW])
      else await expectAsBefore('moment', before, phrase)
      await session.stopEmulatorWallet(deps)
    }
  }, 300_000)

  test('a KeepKey that is unplugged meanwhile', async () => {
    const { usb } = await import('usb') as any
    const keepkey = { deviceDescriptor: { idVendor: 0x2b24, idProduct: 2 } }
    usb.getDeviceList = () => [keepkey]
    engine.fetchFirmwareManifest = engine.syncState = async () => {}
    await engine.start()
    try {
      const before = await wallet('cable')
      usb.emit('detach', keepkey)
      await expectAsBefore('cable', before)
    } finally { engine.stop(); delete engine.fetchFirmwareManifest; delete engine.syncState }
  }, 60_000)

  test('a KeepKey that is plugged in, looked for or slow to answer while an emulator starts or runs', async () => {
    const { usb } = await import('usb') as any
    const cable = { deviceDescriptor: { idVendor: 0x2b24, idProduct: 2 } }
    const sent: string[] = []
    const features = { deviceId: 'KEEPKEY', initialized: true, label: 'my KeepKey', majorVersion: 7, minorVersion: 14, patchVersion: 2 }
    const asked = (what: string) => async () => { sent.push(what) }
    const transport = () => Object.assign(new EventEmitter(), { delegate: {}, call: asked('call'), write: asked('write'), disconnect: async () => {} })
    const keepkey = () => ({ transport: transport(), initialize: async () => features, getFeatures: async () => features, getPublicKeys: asked('key'), loadDevice: asked('phrase'), applySettings: asked('label') })
    const { webUsbAdapter, hidAdapter } = engine
    let answer: Promise<unknown> | undefined
    let paired = 0
    usb.getDeviceList = () => []
    engine.fetchFirmwareManifest = async () => {}
    engine.webUsbAdapter = engine.hidAdapter = { getDevice: async () => undefined }
    await engine.start()
    usb.getDeviceList = () => [cable]
    engine.hidAdapter = { getDevice: async () => ({}), pairRawDevice: async () => { paired++; await answer; return keepkey() } }
    let looks: ReturnType<typeof setInterval> | undefined
    try {
      const late = Promise.withResolvers<void>()
      answer = late.promise
      const pairing = engine.syncState() // it is counting down after a wrong PIN
      await until(() => engine.getDeviceState().state === 'connected_unpaired', 'the KeepKey')
      const before = await wallet('beside')
      late.resolve()
      await pairing
      await expectAsBefore('beside', before)

      usb.emit('attach', cable)
      const { getFeatures } = engine.wallet
      engine.wallet.getFeatures = async () => { throw new Error('busy') }
      await engine.syncState()
      engine.wallet.getFeatures = getFeatures
      expect(states).toEqual([])
      await expectAsBefore('beside', before)

      answer = undefined
      looks = setInterval(() => { usb.emit('attach', cable); void engine.syncState() }, 5)
      const starting = session.startEmulatorWallet(deps, { name: 'beside' })
      await until(() => engine.connectingEmulator && engine.wallet, 'the connection')
      await engine.retryConnect()
      await starting
      expect(engine.isEmulator).toBe(true)
      await expectAsBefore('beside', before)
      await session.loadEmulatorSeed(deps, seed())
      expect([await address(), keychain.loadMnemonic('beside')]).toEqual([NEW_ADDRESS, NEW])
      expect(sent).toEqual([])
      clearInterval(looks)
      await Bun.sleep(1600) // each of these is followed up 1.5 s later

      for (const slow of [false, true]) { // it is found each time that the emulator is gone, but not while one makes way for another
        await session.startEmulatorWallet(deps, { name: 'beside' })
        paired = 0
        const first = child, next = session.startEmulatorWallet(deps, { name: 'beside' })
        await until(() => child !== first, 'the next one')
        if (slow) process.kill(child.pid, 'SIGSTOP')
        await Bun.sleep(1600)
        if (slow) process.kill(child.pid, 'SIGCONT')
        await next
        expect([paired, engine.isEmulator]).toEqual([0, true])
        await session.stopEmulatorWallet(deps)
        await until(() => paired, 'the KeepKey')
      }
    } finally {
      clearInterval(looks)
      engine.stop()
      usb.getDeviceList = () => []
      Object.assign(engine, { webUsbAdapter, hidAdapter })
      delete engine.fetchFirmwareManifest
    }
  }, 60_000)

  test('a connection that fails, and leaves nothing to say once the emulator is stopped', async () => {
    await wallet('mute', false)
    engine.attachTransportListeners = () => { throw new Error('no answer') }
    await expect(engine.connectEmulator().finally(() => { delete engine.attachTransportListeners })).rejects.toThrow('no answer')
    expect(engine.getDeviceState()).toMatchObject({ state: 'error', error: 'Emulator: no answer' })
    await session.stopEmulatorWallet(deps)
    expect(engine.getDeviceState()).toMatchObject({ state: 'disconnected', error: null })
    await session.startEmulatorWallet(deps, { name: 'mute' })
    let asked = 0
    engine.probeBtcXpub = async () => { if (++asked === 2) await emu.stopEmulator(); throw new Error('it ended') } // which says nothing about the wallet
    await expect(engine.connectEmulator().finally(() => { delete engine.probeBtcXpub })).rejects.toThrow('it ended')
    expect(engine.getDeviceState()).toMatchObject({ state: 'disconnected', error: null })
  }, 60_000)

  test('nothing, once it is wiped: no phrase brings it back, and no seed stays beside it', async () => {
    for (const pin of [undefined, '1234']) {
      await wallet('wiped')
      await session.loadEmulatorSeed(deps, seed(OLD, { pin }))
      await expect(session.loadEmulatorSeed(deps, seed(), async () => { throw new Error('not acknowledged') })).rejects.toThrow('not acknowledged')
      keychain.writeWhole(join(folder, 'wiped.enc.replaced'), readFileSync(join(folder, 'wiped.enc')))
      if (pin) await engine.sendPin('1234').catch(() => {})
      await engine.wipeDevice(deps.confirm)
      for (const again of [false, true]) {
        if (again) { await session.stopEmulatorWallet(deps); await session.startEmulatorWallet(deps, { name: 'wiped' }) }
        expect(engine.getDeviceState().state).toBe('needs_init')
        await emu.saveEmulatorState()
        expect(traces('wiped')).toEqual(['wiped.enc', 'wiped.lock'])
        expect(keychain.holdsWallet(onDisk('wiped'))).toBe(false)
      }
    }
  }, 60_000)

  test('an emulator that ends while its wallet is being checked', async () => {
    await wallet('other')
    for (const phrase of [true, false]) for (const what of ['crash', 'stop', 'switch', 'other key, then stop']) {
      const before = await wallet('checked', phrase)
      await session.stopEmulatorWallet(deps)
      let checks = 0
      let meanwhile: Promise<unknown> | undefined
      engine.probeBtcXpub = async function () {
        if (what.startsWith('other')) { delete engine.probeBtcXpub; await session.stopEmulatorWallet(deps); return 'another wallet' }
        if (++checks === 1) throw new Error('no answer') // the engine asks once more, and takes a second failure for a lost seed
        delete engine.probeBtcXpub
        const answer = engine.probeBtcXpub()
        if (what === 'crash') child.kill('SIGKILL')
        else meanwhile = session.stopEmulatorWallet(deps).then(() => what === 'switch' && session.startEmulatorWallet(deps, { name: 'other' }))
        return answer
      }
      await expect(session.startEmulatorWallet(deps, { name: 'checked' })).rejects.toThrow()
      await meanwhile
      expect(emu.getEmulatorStatus().state).toBe(what === 'switch' ? 'running' : 'stopped')
      expect(onDisk('checked').equals(before.image)).toBe(true)
      expect(engine.getDeviceState().state).toBe(what === 'switch' ? 'ready' : 'disconnected')
      await session.stopEmulatorWallet(deps)
      await session.startEmulatorWallet(deps, { name: 'checked' })
      await expectAsBefore('checked', before, phrase)
    }
  }, 90_000)
})
