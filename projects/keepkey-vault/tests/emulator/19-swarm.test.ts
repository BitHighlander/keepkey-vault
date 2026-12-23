/**
 * Many emulators at once, on the real firmware library: make test-emu-swarm
 * Every wallet is made here, in a temporary home with its own key. No USB, no key store.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utils } from 'ethers'
import { confinement, EmulatorSwarm } from '../../src/bun/emulator-swarm'
import { swarmLibrary, swarmStore } from '../../src/bun/emulator-swarm-store'
import type { SwarmInstance, SwarmReply } from '../../src/shared/emulator-swarm'

const source = join(import.meta.dir, '../../src/bun')
const childFile = join(source, 'emulator-child.ts')
const library = process.env.KK_EMU_DYLIB
  ? { path: process.env.KK_EMU_DYLIB, sha256: new Bun.CryptoHasher('sha256').update(readFileSync(process.env.KK_EMU_DYLIB)).digest('hex') }
  : swarmLibrary(source, null)
const home = mkdtempSync(join(tmpdir(), 'kk-swarm-'))
const key = Buffer.alloc(32, 7)
const swarms: EmulatorSwarm[] = []
function swarm(options: { workMs?: number; promptMs?: number } = {}) {
  const made = new EmulatorSwarm({ childFile, store: swarmStore(home, () => key), library: () => library, ...options })
  swarms.push(made)
  return made
}
afterAll(async () => { await Promise.all(swarms.map(s => s.stopAll())); rmSync(home, { recursive: true, force: true }) })

const H = 0x80000000
const eth = [H + 44, H + 60, H, 0, 0]
const btc = { coin: 'Bitcoin', addressNList: [H + 44, H, H, 0, 0], scriptType: 'p2pkh' }
const pid = (s: EmulatorSwarm, id: string): number => (s as any).all.get(id).child.pid
const value = (reply: SwarmReply): any => { if (!reply.ok) throw new Error(reply.error.message); return reply.result }
async function prompted(s: EmulatorSwarm, { id, boot }: SwarmInstance) {
  for (let n = 0; n < 400; n++) { const { prompt } = s.get(id, boot); if (prompt) return prompt; await Bun.sleep(25) }
  throw new Error(`${id} asked nothing`)
}
const signs = (s: EmulatorSwarm, it: SwarmInstance, message: string) =>
  s.call(it.id, it.boot, 'ethSignMessage', [{ addressNList: eth, message: utils.hexlify(utils.toUtf8Bytes(message)) }])
const signer = (reply: SwarmReply, message: string) => utils.verifyMessage(message, value(reply).signature)
const addressOf = async (s: EmulatorSwarm, it: SwarmInstance) => value(await s.call(it.id, it.boot, 'ethGetAddress', [{ addressNList: eth, showDisplay: false }]))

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
    await expect(s.answer(it.id, it.boot, first.id, { approved: true })).rejects.toMatchObject({ status: 409 })
    // Known vector for the public seed, so this is the wallet it says it is.
    expect(value(await s.call(it.id, it.boot, 'btcGetAddress', [{ ...btc, showDisplay: false }]))).toBe('1JAd7XCBzGudGpJQSDSfpmJhiygtLQWaGL')
    await s.stop(it.id, it.boot)
  }, 60_000)

  test('a PIN set in one start locks the next one', async () => {
    const s = swarm()
    let it = await s.start({ id: 'pin', seed: 'abandon', autoApprove: true })
    const address = await addressOf(s, it)
    const set = s.call(it.id, it.boot, 'changePin')
    for (let n = 0; n < 2; n++) { const { id, ...asked } = await prompted(s, it); expect(asked).toEqual({ kind: 'pin', title: '', body: '' }); await s.answer(it.id, it.boot, id, { pin: '1739' }) }
    expect((await set).ok).toBe(true)
    await s.stop(it.id, it.boot)

    it = await s.start({ id: 'pin' })
    for (const [pin, ok] of [['1111', false], ['1739', true]] as const) {
      const ask = s.call(it.id, it.boot, 'ethGetAddress', [{ addressNList: eth, showDisplay: false }])
      const { id, kind } = await prompted(s, it)
      expect(kind).toBe('pin')
      await expect(s.answer(it.id, it.boot, id, { pin: '10' })).rejects.toMatchObject({ status: 400 })
      await s.answer(it.id, it.boot, id, { pin })
      const reply = await ask
      expect(reply.ok).toBe(ok)
      if (reply.ok) expect(reply.result).toBe(address)
    }
    await s.stop(it.id, it.boot)
  }, 60_000)

  test('a hung emulator is stopped alone, and an ignored prompt is declined', async () => {
    const s = swarm({ workMs: 3000, promptMs: 1500 })
    const [stuck, fine] = await Promise.all([s.start({ autoApprove: true }), s.start()])
    process.kill(pid(s, stuck.id), 'SIGSTOP')
    const [lost, ignored] = await Promise.all([signs(s, stuck, 'x').catch(error => error), signs(s, fine, 'y')])
    expect(lost).toMatchObject({ status: 502 })
    expect(ignored).toMatchObject({ ok: false, pages: [{ approved: false }] })
    expect(s.get(stuck.id, stuck.boot).state).toBe('failed')
    expect(await addressOf(s, fine)).toStartWith('0x')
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

  test('only wallet calls go through, and a raw message still meets the prompt', async () => {
    const s = swarm()
    const it = await s.start({ seed: 'alcohol' })
    for (const method of ['constructor', 'loadDevice', 'recover', 'transport', 'send', 'sendPin', 'firmwareErase', '__proto__']) {
      await expect(s.call(it.id, it.boot, method)).rejects.toMatchObject({ status: 400 })
    }
    const ping = s.wire(it.id, it.boot, 1, new Uint8Array([0x0a, 2, 0x68, 0x69, 0x10, 1])) // Ping "hi", with a button press
    await s.answer(it.id, it.boot, (await prompted(s, it)).id, { approved: true })
    expect(value(await ping)).toEqual({ type: 2, data: new Uint8Array([0x0a, 2, 0x68, 0x69]) })
    expect(value(await s.call(it.id, it.boot, 'ping', [{ msg: 'still here' }])).msg).toBe('still here')
    await s.stop(it.id, it.boot)
  }, 60_000)

  test.if(process.platform === 'darwin')('macOS confines an emulator: no files, network or programs', async () => {
    const probe = join(home, 'probe.ts')
    writeFileSync(probe, `
      const no = async (f) => { try { await f(); return 'allowed' } catch { return 'refused' } }
      console.log(JSON.stringify({
        read: await no(() => require('fs').readFileSync(${JSON.stringify(join(process.env.HOME!, '.gitconfig'))})),
        write: await no(() => require('fs').writeFileSync(${JSON.stringify(join(home, 'out'))}, 'x')),
        listen: await no(() => Bun.serve({ port: 0, fetch: () => new Response('') })),
        connect: await no(() => fetch('http://127.0.0.1:1646', { signal: AbortSignal.timeout(2000) })),
        run: await no(() => Bun.spawnSync(['/bin/ls'])),
        library: await no(() => require('bun:ffi').dlopen(${JSON.stringify(library.path)}, { kkemu_is_running: { args: [], returns: 'i32' } })),
      }))`)
    const result = Bun.spawnSync(['/usr/bin/sandbox-exec', '-p', confinement(process.execPath, probe, library.path), process.execPath, '--no-install', '--no-env-file', probe], { cwd: '/', env: {} })
    expect(JSON.parse(result.stdout.toString())).toEqual({ read: 'refused', write: 'refused', listen: 'refused', connect: 'refused', run: 'refused', library: 'allowed' })
  })
})
