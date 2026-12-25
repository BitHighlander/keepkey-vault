/**
 * Many emulators at once. KeepKey Desktop supervises; each emulator is its own
 * process (emulator-child.ts) with one wallet image and one library.
 *
 * What this file guarantees:
 *  - One wallet runs in one emulator. A second start is refused; on macOS also from another Desktop.
 *  - Every request names the emulator and which start of it is meant. There is no "current" one.
 *  - A prompt waits for an answer to that very prompt. Auto-approve is off unless asked for.
 *  - An emulator that hangs, dies or talks nonsense is ended alone. The others do not
 *    notice, and its wallet keeps its last save.
 *  - On macOS an emulator cannot use the network, write a file, start or end another program,
 *    or read anything but itself under /Users and on other disks. Without that it does not start.
 */
import * as core from '@keepkey/hdwallet-core'
import { create, Transport, type KeepKeyHDWallet, type TransportDelegate } from '@keepkey/hdwallet-keepkey'
import { DebugLinkState, MessageType } from '@keepkey/device-protocol/lib/messages_pb'
import { existsSync, realpathSync } from 'node:fs'
import { homedir, setPriority } from 'node:os'
import { dirname } from 'node:path'
import * as bip39 from 'bip39'
import { MAX_SWARM, SWARM_TEST_SEEDS, type SwarmInstance, type SwarmPage, type SwarmPrompt, type SwarmReply, type SwarmSeed } from '../shared/emulator-swarm'

const FLASH_SIZE = 1024 * 1024
const START_MS = 20_000
const SAVE_MS = 10_000
const LOOK_MS = 5_000
/** Silence from an emulator that is working, not waiting for a person. */
const WORK_MS = 120_000
/** hdwallet's own limit for an answer, off. It is 5 seconds for many calls, and after three wrong
 *  PINs the firmware counts to 8 before it says anything. It also runs on while a Mac sleeps, and
 *  then hdwallet uses the device no more. watch() ends an emulator that is silent. */
const NEVER = 2 ** 31 - 1
/** After wrong PINs the firmware counts down on its screen before it asks again, twice as long each
 *  time: 34 minutes after eleven. One that only draws for longer than this is stuck. */
const DRAWS_MS = 40 * 60_000
/** An unanswered prompt is declined, so a script that died does not hold its emulator. */
const PROMPT_MS = 4 * 60_000
/** Firmware up to 7.17 spins while a page waits: a whole core for each emulator. Once its
 *  screen has been still for this long it is frozen, and woken by whatever is sent next. */
const STILL_MS = 1500
/** The reports of the largest answer, 64 KiB. */
const MOST_REPORTS = 1041
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const CONFINE = '/usr/bin/sandbox-exec'
const PROMPTS: Record<number, SwarmPrompt['kind']> = {
  [MessageType.MESSAGETYPE_BUTTONREQUEST]: 'button',
  [MessageType.MESSAGETYPE_PINMATRIXREQUEST]: 'pin',
  [MessageType.MESSAGETYPE_PASSPHRASEREQUEST]: 'passphrase',
}

/** `status` is the HTTP status the API answers with. */
export class SwarmError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502, message: string) { super(message) }
}

/** Where saved swarm wallets live. Never the folder of the owner's own emulator wallets. */
export interface SwarmStore {
  list(): string[]
  load(id: string): Uint8Array | null
  save(id: string, flash: Uint8Array): void
  erase(id: string): void
  /** Throws when the wallet is open elsewhere. Returns the release. */
  lock(id: string): () => void
}
export interface SwarmLibrary { path: string; sha256: string }

/** The wallet calls a request may name. Not the raw transport, and nothing that takes words. */
const CALLS = /^(getFeatures|getPublicKeys|ping|applySettings|applyPolicy|changePin|removePin|clearSession|wipe|cipherKeyValue|decryptKeyValue|bip85GetMnemonic|hiveGetPublicKeys?|hiveSign[A-Z][A-Za-z]+|zcash(DisplayAddress|GetOrchardFVK|SignPczt)|(btc|eth|cosmos|osmosis|thorchain|mayachain|ripple|solana|ton|tron)(GetAddress|SignTx|SignTxTwoStep|SignMessage|SignOffchainMessage|VerifyMessage|SignTypedData|SignTypedHash))$/

function report(type: number, body: number[] = []): Uint8Array {
  const data = new Uint8Array(64)
  data.set([0x3f, 0x23, 0x23, type >> 8, type & 0xff, 0, 0, 0, body.length, ...body])
  return data
}

/** These two take recovery words, and a swarm wallet gets those from Desktop only. */
const TAKES_WORDS: number[] = [MessageType.MESSAGETYPE_LOADDEVICE, MessageType.MESSAGETYPE_RECOVERYDEVICE]
const NO_WORDS = 'A swarm wallet gets its recovery phrase from Desktop.'
/** When the firmware refuses a message (one it does not know, or over 64 KiB), it takes every report
 *  that is left of it for a new message. One of those two could hide there, or a yes to a page nobody saw. */
function checkBody(body: Uint8Array) {
  if (body.length > 0x10000) throw new Error('A message is at most 64 KiB.')
  for (let at = 55; at < body.length; at += 63) {
    if (body[at] !== 0x23 || body[at + 1] !== 0x23) continue
    const type = body[at + 2] << 8 | body[at + 3]
    if (TAKES_WORDS.includes(type)) throw new Error(NO_WORDS)
    if (type === MessageType.MESSAGETYPE_DEBUGLINKDECISION) throw new Error('A message cannot answer a page.')
  }
}

interface Message { type: number; body: Uint8Array }
/** Whole messages out of 64-byte reports: "?##", type, length, then the body. */
class Reports {
  private message?: Message
  private filled = 0
  push(report: Uint8Array): Message | undefined {
    let part = report.subarray(1)
    if (!this.message) {
      const head = new DataView(report.buffer, report.byteOffset, report.length)
      if (head.getUint16(1) !== 0x2323 || head.getUint32(5) > 0x10000) throw new Error('It sent something that is not a message.')
      this.message = { type: head.getUint16(3), body: new Uint8Array(head.getUint32(5)) }
      this.filled = 0
      part = report.subarray(9)
    }
    const { body } = this.message
    body.set(part.subarray(0, body.length - this.filled), this.filled)
    this.filled += part.length
    if (this.filled < body.length) return undefined
    const whole = this.message
    this.message = undefined
    return whole
  }
}

/** One emulator's pipe, as hdwallet wants to see a device. */
class Pipe implements TransportDelegate {
  private inbox: Uint8Array[] = []
  private reader?: { resolve(data: Uint8Array): void; reject(error: Error): void }
  private ended?: Error
  constructor(private readonly id: string, private readonly write: (data: Uint8Array) => void) {}

  receive(data: Uint8Array) {
    const reader = this.reader
    this.reader = undefined
    if (reader) reader.resolve(data)
    else if (this.inbox.push(data) > MOST_REPORTS) throw new Error('It sent more than one answer can hold.')
  }
  clear() { this.inbox.length = 0 }
  end(error: Error) {
    this.ended ??= error
    this.reader?.reject(this.ended)
    this.reader = undefined
  }
  async readChunk(): Promise<Uint8Array> {
    const next = this.inbox.shift()
    if (next) return next
    if (this.ended) throw this.ended
    return new Promise((resolve, reject) => { this.reader = { resolve, reject } })
  }
  async writeChunk(data: Uint8Array) {
    if (this.ended) throw this.ended
    this.write(data)
  }
  async isOpened() { return !this.ended }
  async getDeviceID() { return this.id }
  async connect() {}
  async disconnect() { this.end(new Error('The emulator was disconnected.')) }
  // The debug link stays here: a late answer on it must never end hdwallet's own transport.
  async tryConnectDebugLink() { return false }
}

interface Running extends Omit<SwarmInstance, 'screen' | 'prompt'> {
  screen?: Uint8Array
  /** `shown` once its page has been read; only then can it be seen or answered. */
  prompt?: SwarmPrompt & { shown?: true }
  pages: SwarmPage[]
  child?: ReturnType<typeof Bun.spawn>
  pipe: Pipe
  reports: [Reports, Reports]
  /** The last whole message, in the emulator's own bytes. */
  last?: Message
  wallet?: KeepKeyHDWallet
  /** Loading the seed of a new wallet: Desktop answers that page itself. */
  settingUp?: boolean
  /** hdwallet is waiting for an answer. At any other time nobody has asked for what comes. */
  calling: boolean
  /** The device's own Failure message, when that is how it answered hdwallet's last message. */
  said?: { code?: number; message?: string }
  /** The last prompt was declined, so a refusal is no news. */
  declined?: boolean
  timer?: ReturnType<typeof setTimeout>
  /** When it last showed that it is at work, and when it last answered. */
  heard: number
  answered: number
  still?: ReturnType<typeof setTimeout>
  frozen?: boolean
  release: () => void
  /** Set while a save waits for the image. */
  image?: ReturnType<typeof Promise.withResolvers<Uint8Array | undefined>>
  /** One for each question on the debug pipe. They are answered in order. */
  looks: ((state?: DebugLinkState) => void)[]
  up: ReturnType<typeof Promise.withResolvers<void>>
  gone: ReturnType<typeof Promise.withResolvers<never>>
  ending?: Promise<void>
}

export class EmulatorSwarm {
  private readonly all = new Map<string, Running>()
  /** Never repeats, also not after Desktop restarts, so an old script cannot match a new start. */
  private boots = Date.now()
  private prompts = 0

  constructor(private readonly deps: {
    childFile: string
    store: SwarmStore
    library(build: string | null): SwarmLibrary
    /** Tests shorten the two waits. */
    workMs?: number
    promptMs?: number
  }) {}

  /** Every emulator, and the saved wallets that are not running. */
  list(): SwarmInstance[] {
    const running = [...this.all.values()].map(view)
    const saved = this.deps.store.list().filter(id => !this.all.has(id)).map((id): SwarmInstance =>
      ({ id, boot: 0, state: 'stopped', build: null, autoApprove: false, confined: false, prompt: null, screen: null }))
    return [...running, ...saved].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
  }

  get(id: string, boot: number): SwarmInstance { return view(this.find(id, boot)) }

  /** Start a saved wallet, or make a new one. Without an id it gets the next free name. */
  async start(options: { id?: string; seed?: SwarmSeed; build?: string | null; autoApprove?: boolean } = {}): Promise<SwarmInstance> {
    const saved = this.deps.store.list()
    let id = options.id
    if (id === undefined) for (let n = 1; !id; n++) if (!this.all.has(`swarm-${n}`) && !saved.includes(`swarm-${n}`)) id = `swarm-${n}`
    if (typeof id !== 'string' || !ID.test(id)) throw new SwarmError(400, 'An emulator name is 1 to 32 lowercase letters, digits or dashes.')
    const seed = options.seed ?? 'random'
    if (seed !== 'random' && !Object.keys(SWARM_TEST_SEEDS).includes(seed)) throw new SwarmError(400, `Pick a seed by name: random, ${Object.keys(SWARM_TEST_SEEDS).join(', ')}.`)
    if (options.seed && saved.includes(id)) throw new SwarmError(409, `${id} already has a wallet. Start it without a seed, or erase it first.`)
    const old = this.all.get(id)
    if (old && old.state !== 'failed') throw new SwarmError(409, `${id} is already running.`)
    if (this.all.size - (old ? 1 : 0) >= MAX_SWARM) throw new SwarmError(409, `At most ${MAX_SWARM} emulators run at once.`)

    const build = options.build ?? null
    const library = this.deps.library(build)
    const it: Running = {
      id, boot: ++this.boots, state: 'starting', build, autoApprove: options.autoApprove === true, confined: false,
      pages: [], reports: [new Reports(), new Reports()], calling: true, heard: 0, answered: 0, looks: [], release: this.deps.store.lock(id),
      up: Promise.withResolvers(), gone: Promise.withResolvers(),
      pipe: new Pipe(id, data => this.write(it, 0, data)),
    }
    it.gone.promise.catch(() => {}) // read only while something waits on it
    this.all.set(id, it)
    try {
      const flash = this.deps.store.load(id) ?? new Uint8Array(FLASH_SIZE).fill(0xff)
      this.spawn(it, library)
      this.tell(it, { t: 'boot', library: realpathSync(library.path), sha256: library.sha256, flash }) // confined, it cannot follow a link at home
      flash.fill(0)
      this.watch(it, START_MS)
      await Promise.race([it.up.promise, it.gone.promise])
      this.watch(it, START_MS)
      const transport = await Transport.create(new core.Keyring(), it.pipe)
      const send = transport.call.bind(transport) as (type: number, message: any, options?: object) => Promise<any>
      transport.call = async (type: number, message: any, options?: object) => { // everything hdwallet sends
        it.said = undefined
        checkBody(message.serializeBinary())
        return send(type, message, { ...options, msgTimeout: NEVER })
      }
      const read = transport.readResponse.bind(transport)
      transport.readResponse = debugLink => read(debugLink, NEVER) // after a PIN or a passphrase it takes 5 minutes, whatever the call says
      transport.on(core.Events.FAILURE, (event: core.Event) => { it.said = event.message })
      const wallet = it.wallet = create(transport) as unknown as KeepKeyHDWallet
      let features = await Promise.race([wallet.initialize(), it.gone.promise])
      if (!features.initialized) {
        // Wiped, or an older firmware that cannot read it. New words would be saved over the wallet.
        if (saved.includes(id)) throw new SwarmError(409, `This firmware finds no wallet in ${id}. Start it with the firmware that made it, or erase it first.`)
        it.settingUp = true
        const mnemonic = seed === 'random' ? bip39.generateMnemonic(128) : SWARM_TEST_SEEDS[seed]
        await Promise.race([wallet.loadDevice({ mnemonic, label: id }), it.gone.promise])
        features = await Promise.race([wallet.initialize(), it.gone.promise])
        it.settingUp = false
        await this.save(it)
      }
      it.firmware = `${features.majorVersion}.${features.minorVersion}.${features.patchVersion}`
      this.rest(it)
      it.calling = false
      it.state = 'ready'
      return view(it)
    } catch (error) {
      it.state = 'failed'
      this.kill(it)
      if (this.all.get(id) === it) this.all.delete(id)
      throw error instanceof SwarmError ? error : new SwarmError(502, `${id} did not start: ${refusal(error).message}`)
    }
  }

  /** Stop it and save its wallet. A call that is still waiting ends. */
  async stop(id: string, boot: number): Promise<void> {
    const it = this.find(id, boot)
    return it.ending ??= this.end(it)
  }
  async stopAll(): Promise<void> { await Promise.all([...this.all.values()].map(it => it.ending ??= this.end(it))) }
  /** Desktop is quitting. Every call that has answered is saved already. */
  killAll(): void { for (const it of this.all.values()) this.kill(it) }

  /** Delete a saved wallet. */
  erase(id: string): void {
    if (this.all.has(id)) throw new SwarmError(409, `Stop ${id} before you erase it.`)
    if (!this.deps.store.list().includes(id)) throw new SwarmError(404, `There is no saved emulator ${String(id).slice(0, 40)}.`)
    const release = this.deps.store.lock(id)
    try { this.deps.store.erase(id) } finally { release() }
  }

  /** One hdwallet call. It ends when the device has answered, and says what every page showed. */
  async call(id: string, boot: number, method: string, params: unknown[] = []): Promise<SwarmReply> {
    const it = this.find(id, boot)
    if (typeof method !== 'string' || !CALLS.test(method) || (it.wallet && typeof (it.wallet as any)[method] !== 'function')) throw new SwarmError(400, `There is no wallet call ${String(method).slice(0, 40)}.`)
    if (!Array.isArray(params)) throw new SwarmError(400, 'params is a list.')
    return this.run(it, () => (it.wallet as any)[method](...params))
  }

  /** One raw message, for what hdwallet cannot say yet. The answer is the emulator's own bytes. */
  async wire(id: string, boot: number, type: number, data: Uint8Array): Promise<SwarmReply> {
    const it = this.find(id, boot)
    if (!Number.isInteger(type) || type < 0 || type > 0xffff || data.length > 0x10000) throw new SwarmError(400, 'A message is a type from 0 to 65535 and up to 64 KiB.')
    if (TAKES_WORDS.includes(type)) throw new SwarmError(400, NO_WORDS)
    return this.run(it, async () => {
      it.last = undefined
      // Without hdwallet's lock: it hands a cancel on to the next call, and run() lets in only one anyway.
      try { await it.wallet!.transport.call(type, { serializeBinary: () => data, toObject: () => ({}) } as any, { omitLock: true }) } catch (error) {
        // hdwallet reports an answer it has no name for as a failure. Here it is just an answer.
        if (!it.last || (it.last as Message).type === MessageType.MESSAGETYPE_FAILURE) throw error
      }
      return { type: it.last!.type, data: it.last!.body }
    })
  }

  /** Answer the prompt with this id. A page that is no longer up is never answered. */
  async answer(id: string, boot: number, prompt: number, reply: { approved?: boolean; pin?: string; passphrase?: string }): Promise<void> {
    const it = this.find(id, boot)
    const now = it.prompt
    if (!now?.shown || now.id !== prompt) throw new SwarmError(409, `${id} is not showing prompt ${prompt}.`)
    if (now.kind === 'button') {
      if (typeof reply.approved !== 'boolean') throw new SwarmError(400, 'approved is true or false.')
      return this.press(it, now, reply.approved)
    }
    if (reply.approved === false) return this.decline(it, now)
    const text = now.kind === 'pin' ? reply.pin : reply.passphrase
    if (typeof text !== 'string' || (now.kind === 'pin' && !/^[1-9]{1,9}$/.test(text))) throw new SwarmError(400, now.kind === 'pin' ? 'A PIN is 1 to 9 digits, without 0.' : 'passphrase is text.')
    // A waiting firmware takes only messages of one report.
    if (now.kind === 'passphrase' && Buffer.byteLength(text) > 50) throw new SwarmError(400, 'A passphrase is at most 50 characters, fewer with accents or emoji.')
    it.prompt = undefined // claimed: a second answer finds nothing to answer
    it.declined = false
    this.watch(it)
    if (now.kind === 'passphrase') return it.wallet!.sendPassphrase(text)
    // The device wants positions on its scrambled pad. The person knows digits.
    const pad = (await this.look(it, LOOK_MS))?.getMatrix() ?? ''
    if (pad.length !== 9) return this.fail(it, 'It did not say how its PIN pad is laid out.')
    await it.wallet!.sendPin([...text].map(digit => pad.indexOf(digit) + 1).join(''))
  }

  autoApprove(id: string, boot: number, on: boolean): void {
    const it = this.find(id, boot)
    if (typeof on !== 'boolean') throw new SwarmError(400, 'autoApprove is true or false.')
    it.autoApprove = on
    if (on && it.prompt?.shown && it.prompt.kind === 'button') this.press(it, it.prompt, true)
  }

  private find(id: string, boot: number): Running {
    const it = this.all.get(id)
    if (!it) throw new SwarmError(404, `${String(id).slice(0, 40)} is not running.`)
    if (it.boot !== boot) throw new SwarmError(409, `That was an earlier start of ${id}.`)
    return it
  }

  private async run(it: Running, work: () => Promise<unknown>): Promise<SwarmReply> {
    if (it.state === 'failed') throw new SwarmError(502, `${it.id}: ${it.error}`)
    if (it.state !== 'ready') throw new SwarmError(409, `${it.id} is ${it.state}.`)
    it.state = 'busy'
    it.pipe.clear()
    it.calling = true
    it.gone = Promise.withResolvers() // it keeps all that ever waited for it, replies too, so one for each call
    it.gone.promise.catch(() => {})
    it.said = it.refusal = undefined
    it.declined = false
    const pages = it.pages = []
    this.watch(it)
    let reply: SwarmReply
    try {
      reply = { ok: true, result: await Promise.race([work(), it.gone.promise]), pages }
    } catch (error) {
      if (error instanceof SwarmError) throw error
      reply = { ok: false, error: refusal(error), pages }
      const said = it.said as Running['said']
      if (said) { // hdwallet leaves the device's own words out of some errors
        reply.error = { code: said.code, message: said.message || reply.error.message }
        if (!it.declined) it.refusal = reply.error.message
      }
    }
    it.prompt = undefined
    it.calling = false
    // The device has answered, so the caller gets that answer even if what follows goes wrong.
    try {
      // To some messages the firmware answers more than once. It takes all of the main pipe before
      // the debug pipe, so when it answers there it has said the rest, and hear() has dropped it.
      this.watch(it, SAVE_MS)
      if (it.state === 'busy') await this.look(it)
      if (it.state === 'busy') await this.save(it)
    } catch (error) { if (it.state === 'busy') this.fail(it, `Its wallet could not be saved: ${refusal(error).message}`) }
    if (it.state === 'busy') { this.rest(it); it.state = 'ready' }
    return reply
  }

  /** The firmware wants a button, a PIN or a passphrase. */
  private async ask(it: Running, kind: SwarmPrompt['kind']) {
    const prompt: NonNullable<Running['prompt']> = it.prompt = { id: ++this.prompts, kind, title: '', body: '' }
    this.watch(it, this.deps.promptMs ?? PROMPT_MS, () => kind === 'button' ? this.press(it, prompt, false) : this.decline(it, prompt))
    if (kind === 'button') {
      // The firmware takes one message, draws, then takes the next (confirm_sm.c), so only
      // its second answer is sure to describe the page it has just asked about.
      await this.look(it, LOOK_MS)
      const page = await this.look(it, LOOK_MS)
      if (it.prompt !== prompt) return // the call has ended
      prompt.title = page?.getConfirmTitle() ?? ''
      prompt.body = page?.getConfirmBody() ?? ''
    }
    prompt.shown = true
    if (kind === 'button' && (it.settingUp || it.autoApprove)) this.press(it, prompt, true)
    else this.freezeWhenStill(it)
  }

  private press(it: Running, prompt: SwarmPrompt, approved: boolean) {
    if (it.prompt !== prompt) return
    it.prompt = undefined
    it.declined = !approved
    it.pages.push({ title: prompt.title, body: prompt.body, approved })
    this.watch(it)
    this.write(it, 1, report(MessageType.MESSAGETYPE_DEBUGLINKDECISION, [0x08, approved ? 1 : 0]))
  }

  /** Give up on a PIN or passphrase: the waiting call ends as cancelled. */
  private async decline(it: Running, prompt: SwarmPrompt) {
    if (it.prompt !== prompt) return
    it.prompt = undefined
    it.declined = true
    this.watch(it)
    await it.wallet!.cancel()
  }

  /** What the emulator says is on its screen. Undefined when it has not answered after `ms`, or is gone. */
  private look(it: Running, ms?: number): Promise<DebugLinkState | undefined> {
    return new Promise(resolve => {
      it.looks.push(resolve)
      if (ms) setTimeout(resolve, ms, undefined)
      this.write(it, 1, report(MessageType.MESSAGETYPE_DEBUGLINKGETSTATE))
    })
  }

  private write(it: Running, iface: 0 | 1, data: Uint8Array) {
    try { this.tell(it, { t: 'write', iface, data }) } catch (error) { this.fail(it, `Its pipe is closed: ${(error as Error).message}`) }
  }

  /** Every order to the child. A frozen one is woken first. */
  private tell(it: Running, order: object) {
    clearTimeout(it.still)
    if (it.frozen) { process.kill(it.child!.pid, 'SIGCONT'); it.frozen = false }
    it.child!.send(order)
  }
  // process.kill, not child.kill: Bun's own sends Linux signal numbers, and on a Mac those mean the reverse.
  private freezeWhenStill(it: Running) {
    if (process.platform !== 'darwin' || !it.prompt?.shown) return
    clearTimeout(it.still)
    it.still = setTimeout(() => { try { process.kill(it.child!.pid, 'SIGSTOP'); it.frozen = true } catch { /* it has just ended */ } }, STILL_MS)
  }

  private spawn(it: Running, library: SwarmLibrary) {
    const command = [process.execPath, '--no-install', '--no-env-file', this.deps.childFile]
    it.confined = existsSync(CONFINE)
    if (!it.confined && process.platform === 'darwin') throw new SwarmError(502, `This Mac has no ${CONFINE}, which keeps an emulator away from your files. Nothing was started.`)
    it.child = Bun.spawn(it.confined ? [CONFINE, '-p', confinement(command[0], this.deps.childFile, library.path), ...command] : command, {
      cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'ignore'], serialization: 'advanced',
      ipc: message => { try { this.hear(it, message) } catch (error) { this.fail(it, (error as Error).message) } },
      onExit: (_child, code, signal) => {
        if (it.state !== 'stopping') this.fail(it, `It closed (${signal ?? code}).`)
        it.image?.reject(new Error('it closed first'))
      },
    })
    try { setPriority(it.child.pid, 10) } catch { /* it has ended already */ } // the window comes first
  }

  /** The child runs firmware someone picked, so nothing it says is taken on trust. */
  private hear(it: Running, message: any) {
    if (this.all.get(it.id) !== it || it.state === 'failed') return
    if (message.t === 'read') {
      if (message.iface !== 0 && message.iface !== 1) throw new Error('It named a pipe that does not exist.')
      const whole = it.reports[message.iface as 0 | 1].push(bytes(message.data, 64))
      if (message.iface === 1) {
        if (whole?.type === MessageType.MESSAGETYPE_DEBUGLINKSTATE) it.looks.shift()?.(DebugLinkState.deserializeBinary(whole.body))
        return
      }
      this.alive(it, it.calling)
      if (!it.calling) return
      if (whole) it.last = whole
      it.pipe.receive(message.data)
      if (whole && PROMPTS[whole.type]) void this.ask(it, PROMPTS[whole.type])
    } else if (message.t === 'screen') {
      it.screen = bytes(message.data, 2048)
      if (it.state === 'busy' && it.calling) this.alive(it)
      this.freezeWhenStill(it)
    }
    // After a stop only the last image counts; a save that was under way is older.
    else if (message.t === 'flash') { if (it.state !== 'stopping' || message.last) { it.image?.resolve(message.data && bytes(message.data, FLASH_SIZE)); it.image = undefined } }
    else if (message.t === 'up') it.up.resolve()
    else if (message.t === 'error') this.fail(it, String(message.message).slice(0, 1000)) // why a library does not load comes after its path, up to four times
  }

  /** Ask for the image, and keep it if it changed. */
  private async save(it: Running, order: 'save' | 'stop' = 'save') {
    this.watch(it, SAVE_MS)
    const overtaken = it.image, image = it.image = Promise.withResolvers<Uint8Array | undefined>()
    try {
      this.tell(it, { t: order })
      const flash = await image.promise
      if (!flash) return
      this.deps.store.save(it.id, flash)
      flash.fill(0)
    } finally { overtaken?.reject(new SwarmError(409, `${it.id} was stopped.`)) } // a start or a call was being saved when the stop came
  }

  private async end(it: Running) {
    if (it.state !== 'failed') {
      it.state = 'stopping'
      it.prompt = undefined // too late to answer
      it.calling = false // and to ask: a page would get its own time
      it.gone.reject(new SwarmError(409, `${it.id} was stopped.`))
      try { await this.save(it, 'stop') } catch (error) { console.warn(`[swarm] ${it.id} stopped without a last save:`, refusal(error).message) }
    }
    this.kill(it)
    if (this.all.get(it.id) === it) this.all.delete(it.id)
  }

  private rest(it: Running) { clearTimeout(it.timer) }
  /** `late` comes after this long without a sign of life. setTimeout also counts the time a Mac sleeps, performance.now() does not. */
  private watch(it: Running, ms = this.deps.workMs ?? WORK_MS, late: () => unknown = () => this.fail(it, 'It stopped answering.')) {
    this.rest(it)
    it.heard = it.answered = performance.now()
    const check = () => {
      const left = it.heard + ms - performance.now()
      if (left > 0) it.timer = setTimeout(check, left)
      else late()
    }
    check()
  }
  /** A sign of life. A prompt and a stop have their time, whatever it says meanwhile. */
  private alive(it: Running, answered = false) {
    if (it.prompt || it.state === 'stopping') return
    const now = performance.now()
    if (answered) it.answered = now
    if (now - it.answered < DRAWS_MS) it.heard = now
  }

  private fail(it: Running, why: string) {
    if (it.state === 'failed') return
    console.warn(`[swarm] ${it.id} failed: ${why}`)
    it.state = 'failed'
    it.error = why
    it.gone.reject(new SwarmError(502, `${it.id}: ${why}`))
    this.kill(it)
  }
  private kill(it: Running) {
    this.rest(it)
    clearTimeout(it.still)
    it.prompt = undefined
    it.pipe.end(new Error('The emulator is not running.'))
    for (const answer of it.looks) answer()
    it.child?.kill('SIGKILL')
    it.release()
    it.release = () => {}
  }
}

function view(it: Running): SwarmInstance {
  const { id, boot, state, error, refusal, firmware, build, autoApprove, confined, prompt, screen } = it
  return { id, boot, state, ...(error && { error }), ...(refusal && { refusal }), ...(firmware && { firmware }), build, autoApprove, confined,
    prompt: prompt?.shown ? { id: prompt.id, kind: prompt.kind, title: prompt.title, body: prompt.body } : null,
    screen: screen ? Buffer.from(screen).toString('base64') : null }
}

function bytes(data: unknown, length: number): Uint8Array {
  if (!(data instanceof Uint8Array) || data.length !== length) throw new Error('It sent something of the wrong size.')
  return data
}

/** hdwallet throws an Error, or the device's own Failure message. */
function refusal(error: any): { code?: number; message: string } {
  const said = error?.message
  if (said && typeof said === 'object') return { code: said.code, message: said.message ?? 'The device refused.' }
  return { message: String(said || error?.name || error) }
}

/** macOS: what one emulator may do. Under /Users and on other disks it may read its library, this app's
 *  Bun and its own program, and list the folder that program is in (Bun looks it up there). */
export function confinement(bun: string, childFile: string, library: string): string {
  const path = (value: string) => JSON.stringify(realpathSync(value))
  return `(version 1)(allow default)
(deny network*)(deny mach-lookup)(deny signal)(deny file-write*)(deny process-fork)(deny process-exec*)(allow process-exec (literal ${path(bun)}))
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath ${path(homedir())}))
(allow file-read* (literal ${path(bun)}) (literal ${path(dirname(childFile))}) (literal ${path(childFile)}) (literal ${path(library)}))`
}
