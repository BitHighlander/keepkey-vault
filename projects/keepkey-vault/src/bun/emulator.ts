/**
 * The KeepKey emulator the main window works with.
 *
 * The firmware library runs in a process of its own (emulator-child.ts), never inside
 * Desktop. One that hangs or crashes ends alone; Desktop goes on, and the wallet keeps
 * its last save. The flash image is encrypted on disk and decrypted only into memory.
 * The child gets that image over its pipe and never sees the key: every save is made here.
 *
 *   Desktop ── write, flush, save, stop ──▶ child: libkkemu
 *           ◀── read, screen, flash ───────
 *
 * Release builds carry a verified 7.17 library at Resources/app/emulator/.
 * Select a development build explicitly to use it in place of the bundle.
 */
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'fs'
import { createHash } from 'node:crypto'
import { ALPHA_SHA256, pinnedAlphaRoot } from './alpha-emulator'
import { homedir } from 'os'
import {
  isMacOS, isEmulatorSupported, getOrCreateKey, getPairingStatus, holdsWallet, loadMnemonic, lockFlash,
  loadFlash, saveFlash, setFlashAside, workOnCopy, zeroFlash, listFlashImages, deleteFlash as eraseFlash,
  type EmulatorPairingStatus,
} from './emulator-keychain'
import { bytes, complaint, emulatorChildFile, FLASH_SIZE, spawnEmulator } from './emulator-process'
import { reviewedBundledEmulatorSourceSha256 } from './emulator-signed-provenance'
import { certifiedEmulatorClearSignRoot } from '../shared/emulator-receipt'
import type { EmulatorStatus, EmulatorProcessState } from '../shared/types'
import { emulatorLibFilename, resolveEmulatorLibPath, selectedEmulatorLibrary, type SelectedEmulatorLibrary } from './emulator-library'

const TAG = '[emulator]'
const START_MS = 20_000
/** The UI gives a delete, which stops first, 5 seconds. */
const STOP_MS = 3_000
/** A save takes a quarter second at most, unless the emulator hangs. */
const SAVE_MS = 10_000
/** The wallet is saved this often while anything is said, and once more after that. Closing the
 *  window, a quit from the Dock and a logout leave no time for a last save. */
const SAVE_EVERY_MS = 250
/** What the window plays back at most (PLAYBACK_QUEUE_CAP). */
const MOST_FRAMES = 90
/** Unread reports: four answers of 64 KiB, the largest there is. */
const MOST_REPORTS = 4 * 1041

// ── Dylib resolution (selected development build, bundle, legacy fallback) ──

/** Directory for the user-installed emulator binary. */
function getEmulatorBinDir(): string {
  const dir = join(homedir(), '.keepkey', 'emulator')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Platform filename for the firmware shared library. */
export function getLibFilename(): string {
  return emulatorLibFilename()
}

/** Path to the user-installed emulator library. May not exist yet. */
export function getDylibPath(): string {
  return join(getEmulatorBinDir(), getLibFilename())
}

/** True when the selected or default library is available. */
export function isDylibInstalled(): boolean {
  return getRuntimeDylibPath() !== null
}

/** Resolve the selected library or the app's default. */
export function getRuntimeDylibPath(): string | null {
  return resolveEmulatorLibPath({ importDir: import.meta.dir })
}

/** The firmware the next start loads, or why it can't, with this app's paths. */
export function getRuntimeLibrary(): SelectedEmulatorLibrary {
  return selectedEmulatorLibrary({ importDir: import.meta.dir })
}

// ── The running emulator ────────────────────────────────────────────────

type Waiting<T = void> = ReturnType<typeof Promise.withResolvers<T>>

interface Running {
  flashName: string
  library: SelectedEmulatorLibrary
  /** Encrypts the wallet. Read once: a Keychain that locks later cannot keep it from being saved. */
  key: Buffer
  /** Gives back the lock that keeps other Desktops from the wallet. */
  release(): void
  /** Digest of the library bytes, which the child checks again as it loads them. */
  sha256: string
  /** The ClearSign root the library's certified manifest declares, else null. */
  root: string | null
  readsTestRoot: boolean
  child?: ReturnType<typeof spawnEmulator>['child']
  /** Resolves once it runs, with the image if the firmware changed that as it opened it. */
  up: Waiting<Uint8Array | undefined>
  inbox: [Uint8Array[], Uint8Array[]]
  /** Flushes the child has not confirmed yet. What it sends before that is older. */
  flushing: number
  frames: Uint8Array[]
  /** One for each image asked for. They are answered in order. */
  saves: Waiting[]
  /** An image that could not be written. It is tried again with the next. */
  unsaved?: Uint8Array
  /** Whether there is a wallet in its last image. */
  holds: boolean
  /** Whether the firmware changed the wallet as it opened it. */
  rewritten: boolean
  /** Runs while there may be something to save. */
  saver?: ReturnType<typeof setInterval>
  talked?: boolean
  /** Set once it is told to stop. Resolves when its last image has come, or it has ended. */
  stopping?: Waiting
  over?: boolean
}
let running: Running | null = null
/** Between its spawn and its first word, so that a stop can end it. */
let starting: Running | undefined
/** Ended with an image that could not be written. Nothing else starts before it is: that would lose it. */
let unwritten: Running | undefined

let activeFlashName: string = 'default'
let emuState: EmulatorProcessState = 'stopped'
let emuError: string | undefined
/** Which boot of the emulator is running; 0 when stopped or stopping. A transport connected to
 *  one boot must never read or write another: every connection shares the two pipes. */
let emuInstance = 0
let emuBoots = 0
let onLost: (() => void) | undefined

export function getEmulatorInstance(): number { return emuInstance }
/** Returns the name of the currently active flash image (for mnemonic persistence). */
export function getActiveFlashName(): string { return activeFlashName }
/** Path of the library that is running, so callers can tell which verified build it is. */
export function getLoadedEmulatorLibPath(): string | null { return running?.library.path ?? null }
/** The build the running emulator loaded, as resolved when it started. */
export function getLoadedEmulatorLibrary(): SelectedEmulatorLibrary | null { return running?.library ?? null }
export function getLoadedEmulatorLibrarySha256(): string | null { return running?.sha256 ?? null }
export function emulatorDeclaredClearSignRoot(): string | null { return running?.root ?? null }
/** Whether the running emulator library reads a ClearSign test root. */
export function emulatorReadsClearSignTestRoot(): boolean { return running?.readsTestRoot === true }
/** Called when the emulator ends without having been told to. The status says why. */
export function onEmulatorLost(listener: () => void): void { onLost = listener }

// ── Status ──────────────────────────────────────────────────────────────

export function getEmulatorStatus(): EmulatorStatus {
  const pairing = getPairingStatus()
  return {
    state: emuState,
    bridgeReady: emuState === 'running',
    host: running ? 'libkkemu' : 'not loaded',
    error: emuError,
    ...pairing,
  }
}

export { isMacOS, isEmulatorSupported, getPairingStatus }

// ── Pairing (OS key store key generation) ───────────────────────────────

export function pairEmulator(): EmulatorPairingStatus {
  if (!isEmulatorSupported()) throw new Error('Emulator requires macOS or Windows')
  getOrCreateKey()
  console.log(`${TAG} Emulator paired with Keychain`)
  return getPairingStatus()
}

// ── Start, save, stop ───────────────────────────────────────────────────

/** Starts and stops run one after the other. */
let turn: Promise<unknown> = Promise.resolve()
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = turn.then(work)
  turn = mine.catch(() => {})
  return mine
}

/**
 * Start the selected or default emulator library on a saved wallet, or on a new one.
 * Says in the status when it could not.
 */
export function initEmulator(flashName = 'default'): Promise<EmulatorStatus> { return inTurn(() => start(flashName)) }

/** Save the wallet and end the process. */
export function stopEmulator(): Promise<EmulatorStatus> {
  emuInstance = 0 // every connection ends now, not when this gets its turn
  if (starting) lose(starting, 'It was told to stop.')
  return inTurn(stop)
}

/** Stop and start again in one go. A stop that someone asks for meanwhile comes after it, and ends it. */
export function restartEmulator(flashName: string, between: () => void): Promise<EmulatorStatus> {
  emuInstance = 0
  return inTurn(async () => {
    const stopped = await stop()
    if (stopped.state !== 'stopped') return stopped // its last changes are still to be written
    between()
    return start(flashName)
  })
}

/** After `ms`, but not before what has come meanwhile is read: Desktop may have been busy, or the Mac asleep. */
function after(ms: number, then: () => void): () => void {
  let timer = setTimeout(() => { timer = setTimeout(then, 100) }, ms)
  return () => clearTimeout(timer)
}

async function start(flashName: string): Promise<EmulatorStatus> {
  if (!isEmulatorSupported()) {
    emuError = 'Emulator requires macOS or Windows'
    return getEmulatorStatus()
  }
  if (running) {
    console.log(`${TAG} Emulator already running`)
    // Someone may have started another wallet since the caller looked, and callers load or wipe what they asked for.
    return running.flashName === flashName ? getEmulatorStatus()
      : { ...getEmulatorStatus(), state: 'error', error: `The emulator is running the wallet "${running.flashName}". Stop it first.` }
  }
  if (!writeUnwritten()) return getEmulatorStatus()
  emuState = 'starting'
  emuError = undefined
  activeFlashName = flashName
  let it: Running | undefined
  let release: (() => void) | undefined
  try {
    // The library comes before the flash: a start that cannot work leaves no new wallet file behind.
    // A selected build that can't start names itself; nothing else starts in its place.
    const library = getRuntimeLibrary()
    if (!library.path) throw new Error(library.problem || 'Emulator library unavailable')
    const testRoot = process.env.KK_CLEARSIGN_TEST_ROOT
    const sha256 = createHash('sha256').update(new Uint8Array(readFileSync(library.path))).digest('hex')
    if (library.id === ALPHA_SHA256 && sha256 !== ALPHA_SHA256) throw new Error('1Click alpha emulator integrity check failed')
    if (sha256 === ALPHA_SHA256 && testRoot) throw new Error('Unset KK_CLEARSIGN_TEST_ROOT before running the 1Click alpha emulator')

    release = lockFlash(flashName)
    const key = getOrCreateKey()
    const flash = loadFlash(flashName, key)
    console.log(`${TAG} Flash loaded: ${flashName} (${flash.isNew ? 'new' : 'existing'}, ${flash.buffer.length} bytes)`)
    if (flash.isNew) saveFlash(flash, key)
    const holds = holdsWallet(flash.buffer)

    const mine: Running = it = {
      flashName, library, key, release, sha256, readsTestRoot: false,
      // The pinned alpha embeds the same production public key. A test root was refused above.
      root: pinnedAlphaRoot(library.id, sha256, testRoot) ?? certifiedEmulatorClearSignRoot(sha256, reviewedBundledEmulatorSourceSha256(library.path, sha256)),
      up: Promise.withResolvers(), inbox: [[], []], flushing: 0, frames: [], saves: [], holds, rewritten: false,
    }
    console.log(`${TAG} Starting ${library.path}`)
    mine.child = spawnEmulator(emulatorChildFile(), library.path, {
      message: message => { try { hear(mine, message) } catch (error) { lose(mine, (error as Error).message) } },
      exit: how => lose(mine, `It closed by itself (${how}).`),
    }, testRoot ? { KK_CLEARSIGN_TEST_ROOT: testRoot } : {}).child
    mine.child.send({ t: 'boot', library: realpathSync(library.path), sha256, flash: flash.buffer }) // fenced off, it cannot follow a link at home
    zeroFlash(flash)
    starting = mine
    const inTime = after(START_MS, () => lose(mine, 'It did not start in time.'))
    const opened = await mine.up.promise.finally(() => { inTime(); starting = undefined })
    if (mine.over) throw new Error('The emulator ended as it started.')
    mine.rewritten = holds && !!opened
    if (holds && opened && !holdsWallet(opened)) {
      // Some firmware blanks a wallet it cannot read. That is not saved over it.
      if (!loadMnemonic(flashName)) throw unreadable(flashName)
      setFlashAside(flashName, key)
      keep(mine, opened) // the engine loads the saved phrase into this one
    }
    opened?.fill(0)

    running = mine
    emuState = 'running'
    emuInstance = ++emuBoots
    console.log(`${TAG} Emulator running — flash "${flashName}"`)
  } catch (err: any) {
    if (it) end(it)
    else release?.()
    emuState = 'error'
    emuError = err.message
    console.error(`${TAG} Failed to start the emulator:`, err.message)
  }
  return getEmulatorStatus()
}

async function stop(): Promise<EmulatorStatus> {
  const it = running
  emuInstance = 0 // it may have started after stopEmulator() was called
  emuError = undefined
  if (it) {
    const last = it.stopping = Promise.withResolvers()
    tell(it, { t: 'stop' })
    const inTime = after(STOP_MS, () => {
      console.warn(`${TAG} The emulator did not stop in time. Its wallet keeps its last save.`)
      last.resolve()
    })
    await last.promise.catch(() => {}) // writeUnwritten() says so below
    inTime()
    end(it)
    running = null
    console.log(`${TAG} Emulator stopped`)
  }
  if (writeUnwritten()) emuState = 'stopped'
  return getEmulatorStatus()
}

const unreadable = (name: string) => new Error(`This firmware cannot read the wallet "${name}". Nothing was changed. Start it with the firmware that made it.`)

/** For firmware that says it has no wallet: throws if there is one, which is then newer than it can read. */
export async function expectNoWallet(): Promise<void> {
  await saveEmulatorState() // after a wipe there is none
  if (running?.holds) throw unreadable(running.flashName)
}

/** Save the wallet now, if it has changed. */
export async function saveEmulatorState(): Promise<void> {
  if (running && !running.stopping) await save(running)
}

function save(it: Running): Promise<void> {
  const image = Promise.withResolvers<void>()
  const inTime = after(SAVE_MS, () => image.reject(new Error('The emulator does not answer. Its wallet keeps its last save.')))
  it.saves.push(image)
  tell(it, { t: 'save' })
  return image.promise.finally(inTime)
}

/** Something was said, so there may be something to save. */
function saveSoon(it: Running): void {
  it.talked = true
  it.saver ??= setInterval(() => {
    if (!it.talked) { clearInterval(it.saver); it.saver = undefined } // quiet since the last save: this is the one more
    it.talked = false
    save(it).catch(() => { if (it.unsaved && !it.over) saveSoon(it) }) // tried again until it works: a full disk, or a virus scanner that has the old file open
  }, SAVE_EVERY_MS)
}

/** Write an image, encrypted. Without one, write the one that could not be written before. */
function keep(it: Running, image = it.unsaved): void {
  if (!image) return
  const again = !!it.unsaved
  it.unsaved = image
  it.holds = holdsWallet(image)
  const flash = { name: it.flashName, buffer: Buffer.from(image.buffer, image.byteOffset, image.length), isNew: false }
  try { saveFlash(flash, it.key) } catch (error) {
    if (!again) console.error(`${TAG} The wallet "${it.flashName}" could not be saved:`, (error as Error).message)
    throw error
  }
  zeroFlash(flash)
  it.unsaved = undefined
}

/** False while an emulator that has ended still has changes that cannot be written. The status says why. */
function writeUnwritten(): boolean {
  if (!unwritten) return true
  try { keep(unwritten) } catch (error) {
    emuState = 'error'
    emuError = `The last changes to the wallet "${unwritten.flashName}" could not be saved: ${(error as Error).message}`
    return false
  }
  forgetUnwritten(unwritten.flashName)
  return true
}

// ── The child's pipe ────────────────────────────────────────────────────

function tell(it: Running, order: object): void {
  try { it.child!.send(order) } catch (error) { lose(it, `Its pipe is closed: ${(error as Error).message}`) }
}

/** The child runs firmware someone picked, so nothing it says is taken on trust. */
function hear(it: Running, message: any): void {
  if (it.over) return
  if (message.t === 'read') {
    if (message.iface !== 0 && message.iface !== 1) throw new Error('It named a pipe that does not exist.')
    const report = bytes(message.data, 64)
    if (it.flushing) return
    if (it.inbox[message.iface as 0 | 1].push(report) > MOST_REPORTS) throw new Error('It sent more than anyone can have asked for.')
    saveSoon(it)
  } else if (message.t === 'screen') {
    if (it.frames.push(bytes(message.data, 2048)) > MOST_FRAMES) it.frames.shift()!.fill(0)
  } else if (message.t === 'flushed') {
    if (it.flushing) it.flushing--
  } else if (message.t === 'flash') {
    const image = message.data && bytes(message.data, FLASH_SIZE)
    const waiting = message.last ? it.stopping : it.saves.shift()
    if (!waiting) throw new Error('It sent a wallet that nobody asked for.')
    try {
      keep(it, image)
      waiting.resolve()
      if (message.last) for (const save of it.saves.splice(0)) save.resolve() // it has what they asked for
    } catch (error) { waiting.reject(error) }
  } else if (message.t === 'up') {
    it.readsTestRoot = message.testRoot === true
    it.up.resolve(message.flash && bytes(message.flash, FLASH_SIZE))
  } else if (message.t === 'error') throw new Error(complaint(message.message))
}

/** It crashed, hung while starting, or talked nonsense. Nothing else ends with it. */
function lose(it: Running, why: string): void {
  if (it.over) return
  if (it.stopping) { // it was to end anyway
    console.warn(`${TAG} The emulator ended before its last save: ${why}`)
    return it.stopping.resolve()
  }
  end(it)
  it.up.reject(new Error(`The emulator did not start: ${why}`)) // start() says so
  if (running !== it) return
  console.error(`${TAG} The emulator stopped working: ${why}`)
  running = null
  emuInstance = 0
  emuState = 'error'
  emuError = `The emulator stopped working. ${why} You can start it again: your wallet is as it was last saved.`
  onLost?.()
}

function end(it: Running): void {
  if (it.over) return
  it.over = true
  clearInterval(it.saver)
  it.child?.kill('SIGKILL')
  for (const save of it.saves.splice(0)) save.reject(new Error('The emulator ended before its wallet was saved.'))
  if (it.unsaved) unwritten = it
  else it.release()
}

/** Send a 64-byte report to the emulator. */
export function emuWrite(data: Uint8Array, iface: number): boolean {
  const it = running
  if (!it || it.stopping || data.length !== 64) return false
  tell(it, { t: 'write', iface, data })
  saveSoon(it)
  return running === it
}

/** The next 64-byte report from the emulator, or null when there is none. */
export function emuRead(iface: number): Uint8Array | null {
  return running?.inbox[iface as 0 | 1].shift() ?? null
}

/** Drop everything the emulator has said so far, so that the next connection starts clean. */
export function flushRingBuffers(): void {
  const it = running
  if (!it) return
  it.inbox = [[], []]
  it.flushing++
  tell(it, { t: 'flush' })
}

/**
 * Every screen the firmware has drawn since the last call, oldest first. It draws from
 * inside its own calls, so the window plays these back to show pages, PIN and recovery.
 */
export function emuPopFrames(): Uint8Array[] {
  return running?.frames.splice(0) ?? []
}

/**
 * Another seed, or other firmware, is tried on a wallet: until that counts, its files stay as they are
 * (workOnCopy). What this returns says whether it does.
 */
export function replaceWallet(name: string): (counts: boolean) => Promise<void> {
  if (!writeUnwritten()) throw new Error(emuError) // that is still the wallet as it is
  if (running?.flashName !== name) lockFlash(name)() // another Desktop may be working on its own copy
  const takeCopy = workOnCopy(name)
  return async counts => {
    if (counts) await saveEmulatorState()
    else forgetUnwritten(name)
    takeCopy(counts)
  }
}

/** The firmware has put the running wallet into its own format, which older firmware may not read. That is not saved yet as a start returns. */
export function walletRewritten(): boolean { return running?.rewritten === true }

export { listFlashImages }
/** Give up the last changes of a wallet that could not be written. */
export function forgetUnwritten(name: string): void {
  if (unwritten?.flashName !== name) return
  unwritten.release()
  unwritten = undefined
}
export function deleteFlash(name: string): boolean {
  forgetUnwritten(name.trim())
  return eraseFlash(name)
}
