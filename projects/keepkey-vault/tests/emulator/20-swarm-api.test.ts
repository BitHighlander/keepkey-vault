/**
 * A script's view of the swarm: real HTTP, real firmware, no window. make test-emu-swarm
 * Wallets live in a temporary folder under a test key; no key store, no USB.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { utils } from 'ethers'
import { EMULATOR_SWARM_SETTING } from '../../src/shared/emulator-swarm'

const dir = mkdtempSync(join(tmpdir(), 'kk-swarm-http-'))
mock.module('@keepkey/hdwallet-keepkey-nodehid', () => ({ HIDKeepKeyAdapter: class {} }))
mock.module('electrobun/main', () => ({ Utils: { paths: { userData: dir } } }))
mock.module('electrobun/main/utils', () => ({ paths: { userData: dir } }))
const { swarmStore, swarmLibrary } = await import('../../src/bun/emulator-swarm-store')
const under = process.env.KK_EMU_DYLIB
mock.module('../../src/bun/emulator-swarm-store', () => ({
  swarmStore: () => swarmStore(dir, () => Buffer.alloc(32, 9)),
  swarmLibrary: (from: string, build: string | null) => under && build === null
    ? { path: under, sha256: new Bun.CryptoHasher('sha256').update(readFileSync(under)).digest('hex') } : swarmLibrary(from, build),
}))
const db = await import('../../src/bun/db')
const { AuthStore } = await import('../../src/bun/auth')
const { startRestApi } = await import('../../src/bun/rest-api')
const { stopSwarm } = await import('../../src/bun/emulator-swarm-api')

const KEY = 'synthetic-swarm-key', H = 0x80000000, eth = [H + 44, H + 60, H, 0, 0]
let server: ReturnType<typeof startRestApi>
beforeAll(() => {
  db.initDb()
  db.setSetting('emulator_enabled', '1')
  db.setSetting(EMULATOR_SWARM_SETTING, '1')
  db.storePairing(KEY, { name: 'QA script', url: '', imageUrl: '', addedOn: Date.now(), lastUsedOn: Date.now(), origin: '' })
  const engine: any = Object.assign(new EventEmitter(), { wallet: null, isEmulator: false, getDeviceState: () => ({ state: 'disconnected' }) })
  server = startRestApi(engine, new AuthStore(), 0, { onApiLog() {}, getVersion: () => '1.7.9' } as any, '127.0.0.1')
})
afterAll(async () => { await stopSwarm(); server.stop(true); db.closeDb(); rmSync(dir, { recursive: true, force: true }) })
async function post(what: string, body: unknown = {}) {
  const response = await fetch(`http://127.0.0.1:${server.port}/emulator/swarm/${what}`, { method: 'POST', body: JSON.stringify(body), headers: { Authorization: `Bearer ${KEY}` } })
  return { status: response.status, ...await response.json() as any }
}

test('a script starts emulators, reads each page, answers it, and gets each signature', async () => {
  const its = await Promise.all([1, 2, 3].map(() => post('start')))
  expect(its.map(it => it.status)).toEqual([200, 200, 200])
  expect(new Set(its.map(it => it.id)).size).toBe(3)
  const calls = its.map(({ id, boot }, i) => post('call', { id, boot, method: 'ethSignMessage', params: [{ addressNList: eth, message: utils.hexlify(utils.toUtf8Bytes(`order-${i}`)) }] }))

  // Longer than the server's ordinary 10-second limit for a silent request: a page may wait.
  await Bun.sleep(12_000)
  for (const [i, { id, boot }] of its.entries()) {
    const now = await post('status', { id, boot })
    expect(now).toMatchObject({ state: 'busy', prompt: { kind: 'button', body: `order-${i}` } })
    // The answer names this page of this start of this emulator. Anything else is refused.
    expect((await post('answer', { id, boot, prompt: now.prompt.id + 100, approved: true })).status).toBe(409)
    expect((await post('answer', { id, boot: boot + 100, prompt: now.prompt.id, approved: true })).status).toBe(409)
    expect((await post('answer', { id, boot, prompt: now.prompt.id })).status).toBe(400)
    expect((await post('answer', { id, boot, prompt: now.prompt.id, approved: i !== 1 })).status).toBe(200)
  }
  const replies = await Promise.all(calls)
  expect(replies.map(reply => reply.ok)).toEqual([true, false, true])
  expect(replies.map(reply => reply.pages)).toMatchObject([[{ body: 'order-0', approved: true }], [{ body: 'order-1', approved: false }], [{ body: 'order-2', approved: true }]])
  for (const i of [0, 2]) {
    const { result } = await post('call', { id: its[i].id, boot: its[i].boot, method: 'ethGetAddress', params: [{ addressNList: eth, showDisplay: false }] })
    expect(utils.verifyMessage(`order-${i}`, replies[i].result.signature)).toBe(result)
  }

  // Bytes come back as hex, in a wallet call and in a raw message.
  const [it] = its
  expect((await post('auto-approve', { id: it.id, boot: it.boot, on: true })).autoApprove).toBe(true)
  expect(await post('wire', { id: it.id, boot: it.boot, type: 1, data: '0a0268691001' })).toMatchObject({ ok: true, result: { type: 2, data: '0a026869' }, pages: [{ approved: true }] })
  // They go in as hex too, so what one call answers is what the other takes.
  const cipher = (method: string, value: unknown, encrypt = false) => post('call', { id: it.id, boot: it.boot, method, params: [{ addressNList: eth, key: 'note', value, encrypt, iv: '00'.repeat(16) }] })
  const plain = Buffer.from('thirty-two letters of plain text').toString('hex'), sealed = await cipher('cipherKeyValue', plain, true)
  expect(sealed.result).toMatch(/^[0-9a-f]{64}$/)
  expect(sealed.result).not.toBe(plain)
  expect(await cipher('decryptKeyValue', sealed.result)).toMatchObject({ ok: true, result: plain })
  for (const value of ['plain text', 'abc', undefined]) expect((await cipher('cipherKeyValue', value)).status).toBe(400)
  expect(await post('call', { id: it.id, boot: it.boot, method: 'cosmosSignMessage' })).toEqual({ status: 400, error: 'There is no wallet call cosmosSignMessage.' })

  expect((await post('erase', { id: it.id })).status).toBe(409)
  await post('stop', { id: it.id, boot: it.boot })
  expect((await post('status', { id: it.id, boot: it.boot })).status).toBe(404)
  expect(readdirSync(join(dir, '.keepkey/emulator/swarm'))).toContain(`${it.id}.enc`)
  expect(await post('erase', { id: it.id })).toEqual({ status: 200, ok: true })
  expect((await post('list')).instances.map((one: any) => one.id).sort()).toEqual([its[1].id, its[2].id].sort())
}, 60_000)
