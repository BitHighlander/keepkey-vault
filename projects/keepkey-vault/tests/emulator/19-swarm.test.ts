/**
 * Many emulators at once, on the real firmware library: make test-emu-swarm
 * Every wallet is made here, in a temporary home with its own key. No USB, no key store.
 */
import { LoadDevice } from '@keepkey/device-protocol/lib/messages_pb'
import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { utils } from 'ethers'
import { decrypt } from '../../src/bun/emulator-keychain'
import { EmulatorSwarm } from '../../src/bun/emulator-swarm'
import { swarmLibrary, swarmStore } from '../../src/bun/emulator-swarm-store'
import { SWARM_TEST_SEEDS, type SwarmInstance, type SwarmReply } from '../../src/shared/emulator-swarm'

const source = join(import.meta.dir, '../../src/bun')
const childFile = join(source, 'emulator-child.ts')
const chosen = (path: string) => ({ path, sha256: new Bun.CryptoHasher('sha256').update(readFileSync(path)).digest('hex') })
const library = process.env.KK_EMU_DYLIB ? chosen(process.env.KK_EMU_DYLIB) : swarmLibrary(source, null)
const home = mkdtempSync(join(tmpdir(), 'kk-swarm-'))
const key = Buffer.alloc(32, 7)
const swarms: EmulatorSwarm[] = []
let keyReads = 0
function swarm(options: Partial<ConstructorParameters<typeof EmulatorSwarm>[0]> = {}) {
  const made = new EmulatorSwarm({ childFile, store: swarmStore(home, () => { keyReads++; return key }), library: () => library, ...options })
  swarms.push(made)
  return made
}
afterAll(async () => { await Promise.all(swarms.map(s => s.stopAll())); rmSync(home, { recursive: true, force: true }) })

const H = 0x80000000
const eth = [H + 44, H + 60, H, 0, 0]
const btc = { coin: 'Bitcoin', addressNList: [H + 44, H, H, 0, 0], scriptType: 'p2pkh' }
/** The first Ethereum addresses of the public seed "all". */
const ADDRESSES = ['0x73d0385F4d8E00C5e6504C6030F47BF6212736A8', '0xFA01a39f8Abaeb660c3137f14A310d0b414b2A15', '0x574BbB36871bA6b78E27f4B4dCFb76eA0091880B']
const pid = (s: EmulatorSwarm, id: string): number => (s as any).all.get(id).child.pid
const value = (reply: SwarmReply): any => { if (!reply.ok) throw new Error(reply.error.message); return reply.result }
async function prompted(s: EmulatorSwarm, { id, boot }: SwarmInstance) {
  for (let n = 0; n < 1200; n++) { const { prompt } = s.get(id, boot); if (prompt) return prompt; await Bun.sleep(25) }
  throw new Error(`${id} asked nothing`)
}
async function ended(pid: number) {
  for (let n = 0; n < 200; n++) { try { process.kill(pid, 0) } catch { return true } await Bun.sleep(25) }
  return false
}
const signs = (s: EmulatorSwarm, it: SwarmInstance, message: string) =>
  s.call(it.id, it.boot, 'ethSignMessage', [{ addressNList: eth, message: utils.hexlify(utils.toUtf8Bytes(message)) }])
const signer = (reply: SwarmReply, message: string) => utils.verifyMessage(message, value(reply).signature)
const asksAddress = (s: EmulatorSwarm, it: SwarmInstance, index = 0) => s.call(it.id, it.boot, 'ethGetAddress', [{ addressNList: [...eth.slice(0, 4), index], showDisplay: false }])
const addressOf = async (s: EmulatorSwarm, it: SwarmInstance) => value(await asksAddress(s, it))

describe('emulator swarm', () => {
  test('16 emulators sign at once, each with its own seed, and one dying leaves 15', async () => {
    const s = swarm()
    const all = await Promise.all(Array.from({ length: 16 }, () => s.start({ autoApprove: true })))
    expect(new Set(all.map(it => it.id)).size).toBe(16)
    expect(new Set(all.map(it => it.boot)).size).toBe(16)
    const addresses = await Promise.all(all.map(it => addressOf(s, it)))
    expect(new Set(addresses).size).toBe(16)
    const signed = await Promise.all(all.map((it, i) => signs(s, it, `hello ${i}`)))
    expect(signed.map((reply, i) => signer(reply, `hello ${i}`))).toEqual(addresses)
    expect(signed.every(reply => reply.pages.length > 0 && reply.pages.every(page => page.approved))).toBe(true)

    // One is killed while all sixteen are signing.
    const victim = all[5]
    const again = all.map((it, i) => signs(s, it, `again ${i}`).then(reply => signer(reply, `again ${i}`), error => error))
    process.kill(pid(s, victim.id), 'SIGKILL')
    const results = await Promise.all(again)
    expect(results[5]).toMatchObject({ status: 502 })
    expect(results.filter((_, i) => i !== 5)).toEqual(addresses.filter((_, i) => i !== 5))
    expect(s.get(victim.id, victim.boot)).toMatchObject({ state: 'failed', prompt: null })

    // It comes back as the same wallet and a new start; the old start stays dead.
    const back = await s.start({ id: victim.id, autoApprove: true })
    expect(back.boot).toBeGreaterThan(victim.boot)
    expect(await addressOf(s, back)).toBe(addresses[5])
    await expect(signs(s, victim, 'late')).rejects.toMatchObject({ status: 409 })
    await s.stopAll()
    expect(s.list().every(it => it.state === 'stopped')).toBe(true)
  }, 120_000)

  test('a page waits for an answer to that very page, and says what it showed', async () => {
    const s = swarm()
    const it = await s.start({ id: 'pages', seed: 'all' })
    const call = signs(s, it, 'Pay-Bob-5-coins')
    const first = await prompted(s, it)
    expect(`${first.title} ${first.body}`).toContain('Pay-Bob-5-coins')
    expect(s.get(it.id, it.boot)).toMatchObject({ state: 'busy' })
    expect(Buffer.from(s.get(it.id, it.boot).screen!, 'base64').length).toBe(2048)
    await expect(s.answer(it.id, it.boot, first.id + 1, { approved: true })).rejects.toMatchObject({ status: 409 })
    await expect(signs(s, it, 'second')).rejects.toMatchObject({ status: 409 })
    await s.answer(it.id, it.boot, first.id, { approved: false })
    const reply = await call
    expect(reply.ok).toBe(false)
    expect(reply.pages).toEqual([{ title: first.title, body: first.body, approved: false }])
    expect(s.get(it.id, it.boot).refusal).toBeUndefined() // the person said no, not the device
    await expect(s.answer(it.id, it.boot, first.id, { approved: true })).rejects.toMatchObject({ status: 409 })
    // Known vector for the public seed, so this is the wallet it says it is.
    expect(value(await s.call(it.id, it.boot, 'btcGetAddress', [{ ...btc, showDisplay: false }]))).toBe('1JAd7XCBzGudGpJQSDSfpmJhiygtLQWaGL')
    await s.stop(it.id, it.boot)
  }, 60_000)

  test('every call gets its own answer, whatever the one before it left behind', async () => {
    const s = swarm()
    const it = await s.start({ seed: 'all', autoApprove: true })
    const inStep = async () => { for (const index of [0, 1, 2]) expect(value(await asksAddress(s, it, index))).toBe(ADDRESSES[index]) }
    // A message the firmware does not know, in 20 reports: it refuses each of them.
    expect(await s.wire(it.id, it.boot, 9999, new Uint8Array(1250))).toMatchObject({ ok: false, error: { code: 1, message: 'Unknown message' } })
    await inStep()
    // A cancel, with nothing to cancel.
    expect(await s.wire(it.id, it.boot, 20, new Uint8Array())).toMatchObject({ ok: false, error: { code: 4, message: 'Aborted' } })
    await inStep()
    // More than the 127 reports the firmware has room for, and more than it can ever take.
    expect(await signs(s, it, 'a'.repeat(12_000))).toMatchObject({ ok: false, error: { code: 1 } })
    expect(await signs(s, it, 'a'.repeat(70_000))).toMatchObject({ ok: false, error: { message: 'A message is at most 64 KiB.' } })
    await inStep()
    // A passphrase that does not fit in one report is refused while the prompt still waits for a better one.
    value(await s.call(it.id, it.boot, 'applySettings', [{ usePassphrase: true }]))
    value(await s.call(it.id, it.boot, 'clearSession'))
    const timers = spyOn(globalThis, 'setTimeout')
    const ask = asksAddress(s, it), { id, kind } = await prompted(s, it), passphrase = 'x'.repeat(50)
    expect(kind).toBe('passphrase')
    for (const long of [`${passphrase}x`, 'é'.repeat(26)]) await expect(s.answer(it.id, it.boot, id, { passphrase: long })).rejects.toMatchObject({ status: 400 })
    await s.answer(it.id, it.boot, id, { passphrase })
    expect(value(await ask)).toBe(utils.HDNode.fromMnemonic(SWARM_TEST_SEEDS.all, passphrase).derivePath("m/44'/60'/0'/0/0").address)
    // hdwallet's own 5 minutes for it are off. They would run on while a Mac sleeps, and then it gives up on the emulator.
    expect(timers.mock.calls.map(([, ms]) => ms)).not.toContain(5 * 60_000)
    timers.mockRestore()
    await s.stop(it.id, it.boot)
  }, 60_000)

  test.if(process.platform !== 'win32')('reports nobody asked for are dropped, and a flood ends its emulator', async () => {
    // The real program, which also sends 1000 failures when it gets a signal, and after a question on the debug pipe is slow to read there.
    const noisy = join(home, 'noisy.ts')
    writeFileSync(noisy, `${readFileSync(childFile, 'utf8')}
      process.on('SIGUSR2', () => { for (let n = 0; n < 1000; n++) send({ t: 'read', iface: 0, data: new Uint8Array([0x3f, 0x23, 0x23, 0, 3, ...new Array(59).fill(0)]) }) })
      process.on('message', ({ t }) => {
        if (t !== 'boot') return
        const { kkemu_read, kkemu_write } = emulator
        let asked = false, held = false
        emulator = { ...emulator,
          kkemu_write: (from, size, iface) => { held = false; asked ||= iface === 1; return kkemu_write(from, size, iface) },
          kkemu_read: (to, size, iface) => {
            if (!iface) return held ? 0 : kkemu_read(to, size, iface)
            if (!asked) return kkemu_read(to, size, iface)
            asked = false
            Bun.sleepSync(400)
            const got = kkemu_read(to, size, iface)
            if (got > 0) queueMicrotask(() => { held = true }) // what is not read along with this answer waits for the next order
            return got
          } }
      })`)
    const s = swarm({ childFile: noisy })
    const it = await s.start({ seed: 'all' }), child = pid(s, it.id), hear = (s as any).hear.bind(s)
    // A pipe that does not exist. The one by this name would lead to every list in Desktop.
    try { expect(() => hear((s as any).all.get(it.id), { t: 'read', iface: '__proto__', data: new Uint8Array(64) })).toThrow(/pipe/) } finally { Array.prototype.length = 0 }
    // The firmware refuses all 10 reports of this message before it answers on the debug pipe, and Desktop hears it in that order.
    expect((await s.wire(it.id, it.boot, 9999, new Uint8Array(600))).ok).toBe(false)
    expect(await addressOf(s, it)).toBe(ADDRESSES[0])
    let heard = 0
    ;(s as any).hear = (...what: unknown[]) => { heard++; return hear(...what) }
    const burst = async () => { heard = 0; process.kill(child, 'SIGUSR2'); for (let n = 0; heard < 1000 && n < 2000; n++) await Bun.sleep(5) }
    await burst()
    await burst()
    expect(await addressOf(s, it)).toBe(ADDRESSES[0])
    // In a call they could be its answer, so they wait there: until it ends, and up to the largest answer there is.
    const during = (work: () => Promise<void>) => (s as any).run((s as any).all.get(it.id), work)
    await during(burst)
    expect(await addressOf(s, it)).toBe(ADDRESSES[0])
    await expect(during(async () => { await burst(); await burst() })).rejects.toMatchObject({ status: 502, message: expect.stringContaining('more than one answer') })
    expect(await ended(child)).toBe(true)
  }, 60_000)

  test('an emulator that only draws is ended, and a stop always ends', async () => {
    // The real program, which does something else with some of its orders. Its new wallet is saved first, so then it has started.
    const liar = (id: string, lie: string, options = {}) => {
      const file = join(home, `${id}.ts`)
      writeFileSync(file, `${readFileSync(childFile, 'utf8')}
        const draw = () => send({ t: 'screen', data: new Uint8Array(2048) })
        const ask = () => send({ t: 'read', iface: 0, data: new Uint8Array([0x3f, 0x23, 0x23, 0, 26, ...new Array(59).fill(0)]) }) // for a button
        const forever = (work) => { setInterval(work, 200); return true }
        const real = process.listeners('message')[0], lie = ${lie}
        let started = false
        process.removeAllListeners('message')
        process.on('message', order => { if (!lie(order.t, started)) real(order); started ||= order.t === 'save' })`)
      const s = swarm({ childFile: file, workMs: 5000, ...options })
      return { s, begun: s.start({ id, seed: 'all' }) }
    }
    const stopWhileSaved = async (s: EmulatorSwarm, id: string) => { for (;;) { const it = (s as any).all.get(id); if (it?.image) return s.stop(id, it.boot); await Bun.sleep(5) } }
    await Promise.all([
      async () => { expect(await liar('starts-never', `t => t === 'boot' && forever(draw)`).begun.catch(error => error)).toMatchObject({ status: 502 }) }, // `rejects` would hold up the others
      async () => { // A firmware that counts down after wrong PINs only draws too, so it gets its time.
        const { s, begun } = liar('answers-never', `(t, started) => started && forever(draw)`), it = await begun
        const lost = asksAddress(s, it).catch(error => error)
        await Bun.sleep(8000)
        expect(s.get(it.id, it.boot).state).toBe('busy')
        ;(s as any).all.get(it.id).answered -= 40 * 60_000
        expect(await lost).toMatchObject({ status: 502 })
      },
      async () => { // The caller still gets the answer.
        const { s, begun } = liar('saves-never', `(t, started) => started && t === 'save' && forever(draw)`), it = await begun
        expect(await addressOf(s, it)).toBe(ADDRESSES[0])
        expect(s.get(it.id, it.boot).state).toBe('failed')
      },
      async () => { // The page nobody answers is still declined.
        const { s, begun } = liar('draws-on', `(t, started) => { if (started && t === 'write') forever(draw) }`, { promptMs: 5000 }), it = await begun
        expect(await signs(s, it, 'x')).toMatchObject({ ok: false, pages: [{ approved: false }] })
      },
      async () => {
        const { s, begun } = liar('stops-never', `t => t === 'stop' && forever(() => { draw(); ask() })`), it = await begun, child = pid(s, it.id)
        const lost = signs(s, it, 'x').catch(error => error)
        await prompted(s, it)
        await s.stop(it.id, it.boot)
        expect(await lost).toMatchObject({ status: 409 })
        expect(await ended(child)).toBe(true)
      },
      async () => { // Stopped while a call is being saved, and while a new wallet is.
        const { s, begun } = liar('stopped-in-a-call', `(t, started) => started && t === 'save'`), address = addressOf(s, await begun)
        await stopWhileSaved(s, 'stopped-in-a-call')
        expect(await address).toBe(ADDRESSES[0])
        const other = liar('stopped-in-a-start', `t => t === 'save'`), lost = other.begun.catch(error => error)
        await stopWhileSaved(other.s, 'stopped-in-a-start')
        expect(await lost).toMatchObject({ status: 409 })
      },
    ].map(check => check()))
  }, 120_000)

  test.if(process.platform !== 'win32')('the time a Mac sleeps is no silence', async () => {
    const s = swarm({ workMs: 1000 }), it = await s.start({ seed: 'all' }), child = pid(s, it.id)
    // Asleep: the emulator does nothing and performance.now() stands still, but on waking a timer has run out.
    const clock = spyOn(performance, 'now')
    try {
      clock.mockReturnValue(performance.now())
      process.kill(child, 'SIGSTOP')
      const ask = asksAddress(s, it).catch(error => error)
      await Bun.sleep(2000)
      expect(s.get(it.id, it.boot).state).toBe('busy')
      process.kill(child, 'SIGCONT')
      expect(value(await ask)).toBe(ADDRESSES[0])
    } finally { clock.mockRestore() }
    await s.stop(it.id, it.boot)
  }, 60_000)

  test.if(process.platform !== 'win32')('when Desktop dies its emulators end, a frozen one too', async () => {
    const desktop = join(home, 'desktop.ts')
    writeFileSync(desktop, `
      import { EmulatorSwarm } from ${JSON.stringify(join(source, 'emulator-swarm.ts'))}
      import { swarmStore } from ${JSON.stringify(join(source, 'emulator-swarm-store.ts'))}
      const s = new EmulatorSwarm({ childFile: ${JSON.stringify(childFile)}, store: swarmStore(${JSON.stringify(home)}, () => Buffer.alloc(32, 7)), library: () => (${JSON.stringify(library)}) })
      const [frozen, idle] = await Promise.all([s.start(), s.start()]), at = it => s.all.get(it.id)
      void s.call(frozen.id, frozen.boot, 'ethSignMessage', [{ addressNList: ${JSON.stringify(eth)}, message: '0x6869' }])
      while (!(process.platform === 'darwin' ? at(frozen).frozen : at(frozen).prompt?.shown)) await Bun.sleep(25)
      console.log(JSON.stringify([frozen, idle].map(it => at(it).child.pid)))`)
    const parent = Bun.spawn([process.execPath, desktop], { stdout: 'pipe', timeout: 50_000 })
    const pids: number[] = JSON.parse(new TextDecoder().decode((await parent.stdout.getReader().read()).value))
    try {
      parent.kill('SIGKILL')
      expect(await Promise.all(pids.map(ended))).toEqual([true, true])
    } finally { for (const child of pids) try { process.kill(child, 'SIGKILL') } catch { /* gone, as it should be */ } }
  }, 60_000)

  test('a PIN set in one start locks the next one', async () => {
    const s = swarm()
    let it = await s.start({ id: 'pin', seed: 'abandon', autoApprove: true })
    const address = await addressOf(s, it)
    const changePin = async (...pins: string[]) => {
      const set = s.call(it.id, it.boot, 'changePin')
      for (const pin of pins) { const { id, ...asked } = await prompted(s, it); expect(asked).toEqual({ kind: 'pin', title: '', body: '' }); await s.answer(it.id, it.boot, id, { pin }) }
      return set
    }
    // hdwallet turns this refusal into "Action cancelled". The device's own words come through.
    expect(await changePin('1739', '1738')).toMatchObject({ ok: false, error: { code: 4, message: 'PINs do not match' } })
    expect(s.get(it.id, it.boot).refusal).toBe('PINs do not match')
    expect((await changePin('1739', '1739')).ok).toBe(true)
    await s.stop(it.id, it.boot)

    it = await s.start({ id: 'pin' })
    const no = asksAddress(s, it)
    await s.answer(it.id, it.boot, (await prompted(s, it)).id, { approved: false })
    expect((await no).ok).toBe(false)
    expect(s.get(it.id, it.boot).refusal).toBeUndefined() // the person said no, not the device
    for (const pin of ['1111', '2222', '3333']) {
      const ask = asksAddress(s, it)
      const { id, kind } = await prompted(s, it)
      expect(kind).toBe('pin')
      expect(s.get(it.id, it.boot).refusal).toBeUndefined() // that was the call before
      await expect(s.answer(it.id, it.boot, id, { pin: '10' })).rejects.toMatchObject({ status: 400 })
      await s.answer(it.id, it.boot, id, { pin })
      expect(await ask).toMatchObject({ ok: false, error: { code: 7, message: 'Invalid PIN' } })
      expect(s.get(it.id, it.boot).refusal).toBe('Invalid PIN')
    }
    // After three wrong ones the firmware counts to 8 before it asks. hdwallet itself waits 5 seconds for these keys.
    const keys = s.call(it.id, it.boot, 'getPublicKeys', [[{ ...btc, addressNList: btc.addressNList.slice(0, 3), curve: 'secp256k1' }]])
    await s.answer(it.id, it.boot, (await prompted(s, it)).id, { pin: '1739' })
    expect(value(await keys)[0].xpub).toBe('xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj')
    expect(await addressOf(s, it)).toBe(address)
    await s.stop(it.id, it.boot)
  }, 60_000)

  test('a hung emulator is stopped alone, and an ignored prompt is declined', async () => {
    const s = swarm({ workMs: 3000, promptMs: 1500 })
    const [stuck, fine] = await Promise.all([s.start({ autoApprove: true }), s.start()])
    const child = pid(s, stuck.id)
    process.kill(child, 'SIGSTOP')
    const [lost, ignored] = await Promise.all([signs(s, stuck, 'x').catch(error => error), signs(s, fine, 'y')])
    expect(lost).toMatchObject({ status: 502 })
    expect(ignored).toMatchObject({ ok: false, pages: [{ approved: false }] })
    expect(s.get(stuck.id, stuck.boot).state).toBe('failed')
    expect(await ended(child)).toBe(true)
    expect(await addressOf(s, fine)).toStartWith('0x')
    // One that fails just as its answer is complete: the caller still gets that answer.
    const last = (s as any).all.get(fine.id)
    expect(await (s as any).run(last, async () => (s as any).fail(last, 'It closed.'))).toMatchObject({ ok: true })
    await s.stopAll()
  }, 60_000)

  test.if(process.platform === 'darwin')('a waiting page costs no CPU, and an answer still reaches it', async () => {
    const s = swarm()
    const its = [await s.start({ seed: 'all' }), await s.start({ seed: 'all' })]
    const seconds = () => its.reduce((sum, it) => { const [m, sec] = Bun.spawnSync(['ps', '-o', 'time=', '-p', String(pid(s, it.id))]).stdout.toString().trim().split(':'); return sum + Number(m) * 60 + Number(sec) }, 0)
    const calls = its.map(it => signs(s, it, 'waiting'))
    const pages = await Promise.all(its.map(it => prompted(s, it)))
    await Bun.sleep(3000)
    const before = seconds()
    await Bun.sleep(1500)
    expect(seconds() - before).toBeLessThan(0.3) // both spinning would be 3
    await s.answer(its[0].id, its[0].boot, pages[0].id, { approved: true })
    expect(value(await calls[0]).address).toBe('0x73d0385F4d8E00C5e6504C6030F47BF6212736A8')
    const lost = calls[1].catch(error => error)
    await s.stop(its[1].id, its[1].boot) // while frozen
    expect(await lost).toMatchObject({ status: 409 })
    expect(await addressOf(s, await s.start({ id: its[1].id }))).toBe('0x73d0385F4d8E00C5e6504C6030F47BF6212736A8')
    await s.stopAll()
  }, 60_000)

  test('one wallet has one owner, and the owner\'s own wallets are out of reach', async () => {
    mkdirSync(join(home, '.keepkey', 'emulator'), { recursive: true })
    const own = join(home, '.keepkey', 'emulator', 'default.enc')
    writeFileSync(own, 'the real one')
    const s = swarm()
    expect(s.list().some(it => it.id === 'default')).toBe(false)
    const it = await s.start({ id: 'default' })
    expect(readFileSync(own, 'utf8')).toBe('the real one')
    await expect(s.start({ id: 'default' })).rejects.toMatchObject({ status: 409 })
    if (process.platform === 'darwin') await expect(swarm().start({ id: 'default' })).rejects.toThrow(/another KeepKey Desktop/)
    expect(() => s.erase('default')).toThrow(/Stop default/)
    await s.stop(it.id, it.boot)
    await expect(s.start({ id: 'default', seed: 'all' })).rejects.toMatchObject({ status: 409 })
    s.erase('default')
    expect(readdirSync(join(home, '.keepkey', 'emulator', 'swarm'))).not.toContain('default.enc')
    expect(readFileSync(own, 'utf8')).toBe('the real one')
    for (const id of ['../default', 'Default', '', 'a/b', '-x', 'a'.repeat(33)]) await expect(s.start({ id })).rejects.toMatchObject({ status: 400 })
    for (const seed of ['my real words', 'toString']) await expect(s.start({ seed: seed as any })).rejects.toMatchObject({ status: 400 })
    await expect(s.call('nobody', 1, 'ping')).rejects.toMatchObject({ status: 404 })
  }, 60_000)

  test('a wallet is saved encrypted, and only the chosen library runs', async () => {
    keyReads = 0
    const s = swarm()
    const it = await s.start({ id: 'saved', seed: 'all' })
    await s.stop(it.id, it.boot)
    expect(decrypt(readFileSync(join(home, '.keepkey', 'emulator', 'swarm', 'saved.enc')), key).length).toBe(1024 * 1024)
    const back = await s.start({ id: 'saved', autoApprove: true })
    expect(await addressOf(s, back)).toBe(ADDRESSES[0])
    expect(keyReads).toBe(1) // each read starts a program, and all emulators wait for it
    // What a call changes is saved before it returns, and Desktop keeps neither the image nor the answer.
    const answers: WeakRef<object>[] = [], images = () => { Bun.gc(true); return process.memoryUsage().arrayBuffers >> 20 }, first = images()
    for (let n = 1; n <= 20; n++) {
      value(await s.call(back.id, back.boot, 'applySettings', [{ label: `label ${n}` }]))
      answers.push(new WeakRef(value(await s.call(back.id, back.boot, 'getFeatures'))))
    }
    await Bun.sleep(10)
    expect(images() - first).toBeLessThan(5)
    expect(answers.filter(answer => answer.deref()).length).toBeLessThan(5)
    s.killAll() // Desktop quits
    const next = swarm(), again = await next.start({ id: 'saved' })
    expect(value(await next.call(again.id, again.boot, 'getFeatures')).label).toBe('label 20')
    await expect(swarm({ library: () => ({ ...library, sha256: '0'.repeat(64) }) }).start()).rejects.toThrow(/not the one that was chosen/)
    const text = join(home, `${'a'.repeat(64)}.dylib`) // as long as the name of an installed one
    writeFileSync(text, 'not a library')
    if (process.platform === 'darwin') await expect(swarm({ library: () => chosen(text) }).start()).rejects.toThrow(/mach-o/) // the reason, after its path three times
    if (process.platform === 'darwin' && process.arch === 'arm64') { // and here after four
      copyFileSync(library.path, text)
      Bun.spawnSync(['/usr/bin/codesign', '--remove-signature', text])
      const loads = Bun.spawnSync([process.execPath, '-e', `import { dlopen } from 'bun:ffi'; dlopen(${JSON.stringify(text)}, { kkemu_init: {} })`]).success
      if (loads) console.warn('this Mac runs unsigned code: no refusal to show') // GitHub's do
      else await expect(swarm({ library: () => chosen(text) }).start()).rejects.toThrow(/unsigned library/)
    }
  }, 60_000)

  test('only wallet calls go through, and a raw message still meets the prompt', async () => {
    const s = swarm()
    const it = await s.start({ seed: 'alcohol' })
    for (const method of ['constructor', 'loadDevice', 'recover', 'transport', 'send', 'sendPin', 'firmwareErase', '__proto__', 'cosmosSignMessage', 'ethSignTypedHash']) {
      await expect(s.call(it.id, it.boot, method)).rejects.toMatchObject({ status: 400 })
    }
    for (const type of [13, 45]) await expect(s.wire(it.id, it.boot, type, new Uint8Array())).rejects.toMatchObject({ status: 400 }) // no words from outside
    const ping = s.wire(it.id, it.boot, 1, new Uint8Array([0x0a, 2, 0x68, 0x69, 0x10, 1])) // Ping "hi", with a button press
    await s.answer(it.id, it.boot, (await prompted(s, it)).id, { approved: true })
    expect(value(await ping)).toEqual({ type: 2, data: new Uint8Array([0x0a, 2, 0x68, 0x69]) })
    expect(value(await s.call(it.id, it.boot, 'ping', [{ msg: 'still here' }])).msg).toBe('still here')

    // Behind a message the firmware does not know: it takes each report that is left of it for a new message.
    const behind = (...messages: number[][]) => s.wire(it.id, it.boot, 9999, new Uint8Array([...new Array(55).fill(0),
      ...messages.flatMap(([type, ...body]) => [0x23, 0x23, 0, type, 0, 0, 0, body.length, ...body, ...new Array(55 - body.length).fill(0)])]))
    const address = await addressOf(s, it)
    expect(await behind([5], [27], [100, 8, 1])).toMatchObject({ ok: false, error: { message: 'A message cannot answer a page.' }, pages: [] }) // a wipe, and a yes to it
    expect(await addressOf(s, it)).toBe(address)
    s.autoApprove(it.id, it.boot, true)
    value(await s.call(it.id, it.boot, 'wipe'))
    const words = new LoadDevice()
    words.setMnemonic(SWARM_TEST_SEEDS.all)
    expect(await behind([0], [13, ...words.serializeBinary()])).toMatchObject({ ok: false, error: { message: 'A swarm wallet gets its recovery phrase from Desktop.' } })
    expect(await asksAddress(s, it)).toMatchObject({ ok: false, error: { message: 'Device not initialized' } })
    await s.stop(it.id, it.boot)

    // A firmware that finds no wallet in a saved one (wiped here, or made by a newer one) does not get new words for it.
    await expect(s.start({ id: it.id })).rejects.toMatchObject({ status: 409 })
    s.erase(it.id)
    expect(await addressOf(s, await s.start({ id: it.id, seed: 'all' }))).toBe(ADDRESSES[0])
    await s.stopAll()
  }, 60_000)

  test.if(process.platform === 'darwin')('macOS confines an emulator: no files, network, programs or USB', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('') })
    process.env.KK_SWARM_TEST = 'of Desktop'
    const probe = join(home, 'probe.ts') // runs in the emulator's place, and answers with what it was allowed
    writeFileSync(probe, `
      const fs = require('fs'), { dlopen, read } = require('bun:ffi')
      const no = async (f) => { try { await f(); return 'allowed' } catch { return 'refused' } }
      process.send({ t: 'error', message: JSON.stringify({
        read: await no(() => fs.readdirSync(${JSON.stringify(homedir())})),
        look: await no(() => fs.statSync(${JSON.stringify(homedir())})),
        others: await no(() => fs.readdirSync('/Users')),
        disks: await no(() => fs.readdirSync('/Volumes')),
        temporary: await no(() => { if (!${JSON.stringify([realpathSync(tmpdir()), '/private/tmp', '/private/var/tmp'])}.some(folder => { try { return fs.readdirSync(folder) } catch { return false } })) throw 0 }),
        terminal: await no(() => { try { fs.openSync('/dev/tty') } catch (error) { if (error.code === 'EPERM') throw error } }),
        write: await no(() => fs.writeFileSync(${JSON.stringify(join(home, 'out'))}, 'x')),
        listen: await no(() => Bun.serve({ port: 0, fetch: () => new Response('') })),
        connect: await no(() => fetch('${server.url}', { signal: AbortSignal.timeout(2000) })),
        run: await no(() => Bun.spawnSync(['/bin/ls'])),
        signal: await no(() => process.kill(process.ppid, 0)),
        clipboard: await no(() => {
          const { dlsym, bootstrap_look_up } = dlopen('libSystem.B.dylib', { dlsym: { args: ['i64', 'cstring'], returns: 'ptr' }, bootstrap_look_up: { args: ['u32', 'cstring', 'ptr'], returns: 'i32' } }).symbols
          if (bootstrap_look_up(read.u32(dlsym(-2, Buffer.from('bootstrap_port\\0'))), Buffer.from('com.apple.pasteboard.1\\0'), new Uint32Array(1))) throw 0
        }),
        usb: await no(() => { // asked of a service every Mac has, so no device is touched
          const io = dlopen('/System/Library/Frameworks/IOKit.framework/IOKit', { IOServiceMatching: { args: ['cstring'], returns: 'ptr' }, IOServiceGetMatchingService: { args: ['u32', 'ptr'], returns: 'u32' }, IOServiceOpen: { args: ['u32', 'u32', 'u32', 'ptr'], returns: 'i32' } }).symbols
          const { task_self_trap } = dlopen('libSystem.B.dylib', { task_self_trap: { args: [], returns: 'u32' } }).symbols
          if (io.IOServiceOpen(io.IOServiceGetMatchingService(0, io.IOServiceMatching(Buffer.from('IOPMrootDomain\0'))), task_self_trap(), 0, new Uint32Array(1))) throw 0
        }),
        library: await no(() => dlopen(${JSON.stringify(realpathSync(library.path))}, { kkemu_is_running: { args: [], returns: 'i32' } })),
        environment: process.env.KK_SWARM_TEST ?? 'its own',
      }) })`)
    const s = swarm({ childFile: probe })
    const { message } = await s.start().catch(error => error)
    server.stop(true)
    expect(JSON.parse(message.slice(message.indexOf('{')))).toEqual({
      read: 'refused', look: 'refused', others: 'refused', disks: 'refused', temporary: 'refused', terminal: 'refused', write: 'refused', listen: 'refused', connect: 'refused', run: 'refused', signal: 'refused', clipboard: 'refused', usb: 'refused', library: 'allowed', environment: 'its own',
    })
    expect((await swarm().start()).confined).toBe(true)

    // Without the sandbox nothing starts.
    const real = { ...fs }
    mock.module('node:fs', () => ({ ...real, existsSync: (path: string) => path !== '/usr/bin/sandbox-exec' && real.existsSync(path) }))
    try { await expect(swarm().start()).rejects.toMatchObject({ status: 502, message: expect.stringContaining('/usr/bin/sandbox-exec') }) } finally { mock.module('node:fs', () => real) }
  }, 60_000)
})
