/**
 * Many emulators at once. KeepKey Desktop supervises; each emulator is its own
 * process (emulator-child.ts) with one wallet image and one library.
 *
 * What this file guarantees:
 *  - One wallet runs in one emulator. A second start is refused, also from another Desktop.
 *  - Every request names the emulator and which start of it is meant. There is no "current" one.
 *  - A prompt waits for an answer to that very prompt. Auto-approve is off unless asked for.
 *  - An emulator that hangs, dies or talks nonsense is ended alone. The others do not
 *    notice, and its wallet keeps its last save.
 *  - On macOS an emulator cannot use the network, write a file, read the owner's home
 *    folder or start a program.
 */
import * as core from '@keepkey/hdwallet-core'
import { create, Transport, TransportTimeoutError, type KeepKeyHDWallet, type TransportDelegate } from '@keepkey/hdwallet-keepkey'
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
/** An unanswered prompt is declined, so a script that died does not hold its emulator.
 *  hdwallet gives up on the whole device after 5 minutes; this comes first. */
const PROMPT_MS = 4 * 60_000
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const CONFINE = '/usr/bin/sandbox-exec'
const PROMPTS: Record<number, SwarmPrompt['kind']> = {
  [MessageType.MESSAGETYPE_BUTTONREQUEST]: 'button',
  [MessageType.MESSAGETYPE_PINMATRIXREQUEST]: 'pin',
  [MessageType.MESSAGETYPE_PASSPHRASEREQUEST]: 'passphrase',
}

/** `status` is the HTTP status the API answers with. */
export class SwarmError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 502 | 504, message: string) { super(message) }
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
    else this.inbox.push(data)
  }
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
  timer?: ReturnType<typeof setTimeout>
  release: () => void
  image?: (flash: Uint8Array | undefined) => void
  looking?: (state: DebugLinkState) => void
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
      pages: [], reports: [new Reports(), new Reports()], release: this.deps.store.lock(id),
      up: Promise.withResolvers(), gone: Promise.withResolvers(),
      pipe: new Pipe(id, data => this.write(it, 0, data)),
    }
    it.gone.promise.catch(() => {}) // read only while something waits on it
    this.all.set(id, it)
    try {
      const flash = this.deps.store.load(id) ?? new Uint8Array(FLASH_SIZE).fill(0xff)
      this.spawn(it, library)
      it.child!.send({ t: 'boot', library: library.path, sha256: library.sha256, flash })
      flash.fill(0)
      this.watch(it, START_MS)
      await Promise.race([it.up.promise, it.gone.promise])
      const wallet = it.wallet = create(await Transport.create(new core.Keyring(), it.pipe)) as unknown as KeepKeyHDWallet
      let features = await Promise.race([wallet.initialize(), it.gone.promise])
      if (!features.initialized) {
        it.settingUp = true
        const mnemonic = seed === 'random' ? bip39.generateMnemonic(128) : SWARM_TEST_SEEDS[seed]
        await Promise.race([wallet.loadDevice({ mnemonic, label: id }), it.gone.promise])
        features = await Promise.race([wallet.initialize(), it.gone.promise])
        it.settingUp = false
        await this.save(it)
      }
      it.firmware = `${features.majorVersion}.${features.minorVersion}.${features.patchVersion}`
      this.rest(it)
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
    if (typeof method !== 'string' || !CALLS.test(method)) throw new SwarmError(400, `There is no wallet call ${String(method).slice(0, 40)}.`)
    if (!Array.isArray(params)) throw new SwarmError(400, 'params is a list.')
    return this.run(it, () => (it.wallet as any)[method](...params))
  }

  /** One raw message, for what hdwallet cannot say yet. The answer is the emulator's own bytes. */
  async wire(id: string, boot: number, type: number, data: Uint8Array): Promise<SwarmReply> {
    const it = this.find(id, boot)
    if (!Number.isInteger(type) || type < 0 || type > 0xffff || data.length > 0x10000) throw new SwarmError(400, 'A message is a type from 0 to 65535 and up to 64 KiB.')
    return this.run(it, async () => {
      it.last = undefined
      try { await it.wallet!.transport.call(type, { serializeBinary: () => data, toObject: () => ({}) } as any, { msgTimeout: core.LONG_TIMEOUT }) } catch (error) {
        // hdwallet reports an answer it has no name for as a failure. Here it is just an answer.
        if (error instanceof TransportTimeoutError || !it.last || (it.last as Message).type === MessageType.MESSAGETYPE_FAILURE) throw error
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
    it.prompt = undefined // claimed: a second answer finds nothing to answer
    this.watch(it)
    if (now.kind === 'passphrase') return it.wallet!.sendPassphrase(text)
    // The device wants positions on its scrambled pad. The person knows digits.
    const pad = (await this.look(it))?.getMatrix() ?? ''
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
    const pages = it.pages = []
    this.watch(it)
    let reply: SwarmReply
    try {
      reply = { ok: true, result: await Promise.race([work(), it.gone.promise]), pages }
    } catch (error) {
      if (error instanceof SwarmError) throw error
      // hdwallet will not use a device again once it has given up on it.
      if (error instanceof TransportTimeoutError) { this.fail(it, 'It stopped answering.'); throw new SwarmError(504, `${it.id}: ${it.error}`) }
      reply = { ok: false, error: refusal(error), pages }
    }
    it.prompt = undefined
    // The device has answered, so the caller gets that answer even if saving then goes wrong.
    try { await this.save(it) } catch (error) { this.fail(it, `Its wallet could not be saved: ${refusal(error).message}`) }
    this.rest(it)
    if (it.state === 'busy') it.state = 'ready'
    return reply
  }

  /** The firmware wants a button, a PIN or a passphrase. */
  private async ask(it: Running, kind: SwarmPrompt['kind']) {
    const prompt: NonNullable<Running['prompt']> = it.prompt = { id: ++this.prompts, kind, title: '', body: '' }
    this.watch(it, this.deps.promptMs ?? PROMPT_MS, () => kind === 'button' ? this.press(it, prompt, false) : this.decline(it, prompt))
    if (kind === 'button') {
      // The firmware takes one message, draws, then takes the next (confirm_sm.c), so only
      // its second answer is sure to describe the page it has just asked about.
      await this.look(it)
      const page = await this.look(it)
      if (it.prompt !== prompt) return // the call has ended
      prompt.title = page?.getConfirmTitle() ?? ''
      prompt.body = page?.getConfirmBody() ?? ''
    }
    prompt.shown = true
    if (kind === 'button' && (it.settingUp || it.autoApprove)) this.press(it, prompt, true)
  }

  private press(it: Running, prompt: SwarmPrompt, approved: boolean) {
    if (it.prompt !== prompt) return
    it.prompt = undefined
    it.pages.push({ title: prompt.title, body: prompt.body, approved })
    this.watch(it)
    this.write(it, 1, report(MessageType.MESSAGETYPE_DEBUGLINKDECISION, [0x08, approved ? 1 : 0]))
  }

  /** Give up on a PIN or passphrase: the waiting call ends as cancelled. */
  private async decline(it: Running, prompt: SwarmPrompt) {
    if (it.prompt !== prompt) return
    it.prompt = undefined
    this.watch(it)
    await it.wallet!.cancel()
  }

  /** What the emulator says is on its screen. Undefined when it does not answer. */
  private look(it: Running): Promise<DebugLinkState | undefined> {
    return new Promise(resolve => {
      it.looking = resolve
      setTimeout(resolve, LOOK_MS, undefined)
      this.write(it, 1, report(MessageType.MESSAGETYPE_DEBUGLINKGETSTATE))
    })
  }

  private write(it: Running, iface: 0 | 1, data: Uint8Array) {
    try { it.child!.send({ t: 'write', iface, data }) } catch (error) { this.fail(it, `Its pipe is closed: ${(error as Error).message}`) }
  }

  private spawn(it: Running, library: SwarmLibrary) {
    const command = [process.execPath, '--no-install', '--no-env-file', this.deps.childFile]
    it.confined = existsSync(CONFINE)
    it.child = Bun.spawn(it.confined ? [CONFINE, '-p', confinement(command[0], this.deps.childFile, library.path), ...command] : command, {
      cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'ignore'], serialization: 'advanced',
      ipc: message => { try { this.hear(it, message) } catch (error) { this.fail(it, (error as Error).message) } },
      onExit: (_child, code, signal) => { if (it.state !== 'stopping') this.fail(it, `It closed (${signal ?? code}).`) },
    })
    try { setPriority(it.child.pid, 10) } catch { /* it has ended already */ } // the window comes first
  }

  /** The child runs firmware someone picked, so nothing it says is taken on trust. */
  private hear(it: Running, message: any) {
    if (this.all.get(it.id) !== it || it.state === 'failed') return
    if (!it.prompt) it.timer?.refresh()
    if (message.t === 'read') {
      const whole = it.reports[message.iface as 0 | 1].push(bytes(message.data, 64))
      if (message.iface === 1) {
        if (whole?.type === MessageType.MESSAGETYPE_DEBUGLINKSTATE) it.looking?.(DebugLinkState.deserializeBinary(whole.body))
        return
      }
      if (whole) it.last = whole
      it.pipe.receive(message.data)
      if (whole && PROMPTS[whole.type]) void this.ask(it, PROMPTS[whole.type])
    } else if (message.t === 'screen') it.screen = bytes(message.data, 2048)
    // After a stop only the last image counts; a save that was under way is older.
    else if (message.t === 'flash') { if (it.state !== 'stopping' || message.last) it.image?.(message.data && bytes(message.data, FLASH_SIZE)) }
    else if (message.t === 'up') it.up.resolve()
    else if (message.t === 'error') this.fail(it, String(message.message).slice(0, 200))
  }

  /** Ask for the image, and keep it if it changed. */
  private async save(it: Running, order: 'save' | 'stop' = 'save') {
    this.watch(it, SAVE_MS)
    const image = new Promise<Uint8Array | undefined>(resolve => { it.image = resolve })
    it.child!.send({ t: order })
    const flash = await Promise.race([image, it.child!.exited.then(() => { throw new Error('it closed first') })])
    if (!flash) return
    this.deps.store.save(it.id, flash)
    flash.fill(0)
  }

  private async end(it: Running) {
    if (it.state !== 'failed') {
      it.state = 'stopping'
      it.gone.reject(new SwarmError(409, `${it.id} was stopped.`))
      try { await this.save(it, 'stop') } catch (error) { console.warn(`[swarm] ${it.id} stopped without a last save:`, refusal(error).message) }
    }
    this.kill(it)
    if (this.all.get(it.id) === it) this.all.delete(it.id)
  }

  private rest(it: Running) { clearTimeout(it.timer); it.timer = undefined }
  private watch(it: Running, ms = this.deps.workMs ?? WORK_MS, late: () => unknown = () => this.fail(it, 'It stopped answering.')) {
    this.rest(it)
    it.timer = setTimeout(late, ms)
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
    it.prompt = undefined
    it.pipe.end(new Error('The emulator is not running.'))
    it.child?.kill('SIGKILL')
    it.release()
    it.release = () => {}
  }
}

function view(it: Running): SwarmInstance {
  const { id, boot, state, error, firmware, build, autoApprove, confined, prompt, screen } = it
  return { id, boot, state, ...(error && { error }), ...(firmware && { firmware }), build, autoApprove, confined,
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

/** macOS: what one emulator may do. At home it may read its library, this app's Bun and its
 *  own program, and list the folder that program is in (Bun looks it up there). */
export function confinement(bun: string, childFile: string, library: string): string {
  const path = (value: string) => JSON.stringify(realpathSync(value))
  return `(version 1)(allow default)
(deny network*)(deny file-write*)(deny process-fork)(deny process-exec*)(allow process-exec (literal ${path(bun)}))
(deny file-read-data (subpath ${path(homedir())}))
(allow file-read-data (literal ${path(bun)}) (literal ${path(dirname(childFile))}) (literal ${path(childFile)}) (literal ${path(library)}))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))`
}
