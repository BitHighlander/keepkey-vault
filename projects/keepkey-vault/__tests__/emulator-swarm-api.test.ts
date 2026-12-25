/** The swarm's switch and its API, over real HTTP with a real settings database. No firmware runs here
 *  (tests/emulator/20-swarm-api.test.ts does that), and nothing in the owner's home folder is read. */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { EMULATOR_SWARM_DISABLED, EMULATOR_SWARM_SETTING } from '../src/shared/emulator-swarm'

const dir = mkdtempSync(join(tmpdir(), 'vault-swarm-api-'))
mock.module('@keepkey/hdwallet-keepkey-nodehid', () => ({ HIDKeepKeyAdapter: class {} }))
mock.module('electrobun/main', () => ({ Utils: { paths: { userData: dir } } }))
mock.module('electrobun/main/utils', () => ({ paths: { userData: dir } }))
const store = await import('../src/bun/emulator-swarm-store')
const swarmStore = store.swarmStore
mock.module('../src/bun/emulator-swarm-store', () => ({ ...store, swarmStore: () => swarmStore(dir, () => Buffer.alloc(32, 1)) }))
const db = await import('../src/bun/db')
const { AuthStore } = await import('../src/bun/auth')
const { startRestApi } = await import('../src/bun/rest-api')

const KEY = 'synthetic-swarm-key'
let server: ReturnType<typeof startRestApi>
const logged: any[] = []
beforeAll(() => {
  db.initDb()
  db.storePairing(KEY, { name: 'QA script', url: '', imageUrl: '', addedOn: Date.now(), lastUsedOn: Date.now(), origin: '' })
  // No KeepKey is connected: the swarm must not need one, or wait for one.
  const engine: any = Object.assign(new EventEmitter(), { wallet: null, isEmulator: false, getDeviceState: () => ({ state: 'disconnected' }) })
  server = startRestApi(engine, new AuthStore(), 0, { onApiLog: (entry: any) => logged.push(entry), getVersion: () => '1.7.9' } as any, '127.0.0.1')
})
afterAll(() => { server.stop(true); db.closeDb(); rmSync(dir, { recursive: true, force: true }) })
const switches = (emulator: string, swarm: string) => { db.setSetting('emulator_enabled', emulator); db.setSetting(EMULATOR_SWARM_SETTING, swarm) }
async function post(what: string, body: unknown = {}, key: string | null = KEY) {
  const response = await fetch(`http://127.0.0.1:${server.port}/emulator/swarm/${what}`, { method: 'POST', body: JSON.stringify(body), headers: key ? { Authorization: `Bearer ${key}` } : {} })
  return { status: response.status, data: await response.json() as any }
}

describe('emulator swarm API', () => {
  test('a new install has it off, and it needs the emulator switch as well', async () => {
    expect(db.getSetting(EMULATOR_SWARM_SETTING)).toBeNull()
    for (const [emulator, swarm] of [[null, null], ['0', '1'], ['1', '0']] as const) {
      if (emulator) switches(emulator, swarm!)
      for (const what of ['list', 'start', 'status', 'call', 'wire', 'answer', 'auto-approve', 'stop', 'erase']) expect(await post(what)).toEqual({ status: 403, data: { error: EMULATOR_SWARM_DISABLED } })
    }
    switches('1', '1')
    expect(await post('list')).toEqual({ status: 200, data: { instances: [] } })
  })

  describe('on', () => {
    beforeEach(() => switches('1', '1'))
    test('needs a pairing key', async () => {
      expect((await post('list', {}, null)).status).toBe(401)
      expect((await post('list', {}, 'someone-else')).status).toBe(401)
    })
    test('refuses what it does not know, and never falls back to some other emulator', async () => {
      for (const body of [[], 'x', null, 7]) expect((await post('list', body)).status).toBe(400)
      expect((await post('seed')).status).toBe(404)
      for (const id of ['../default', 'A', '', 7]) expect((await post('start', { id })).status).toBe(400)
      expect((await post('start', { seed: 'legal winner thank year wave sausage worth useful legal winner thank yellow' })).data.error).toContain('Pick a seed by name')
      for (const what of ['status', 'call', 'answer', 'auto-approve', 'stop']) expect((await post(what, {})).status).toBe(404)
      expect((await post('wire', { id: 'swarm-1', boot: 1, type: 1, data: 'zz' })).status).toBe(400)
      for (const params of [undefined, [], [{ value: 'plain text' }], [{ value: '00', iv: 'zz' }]]) expect((await post('call', { id: 'swarm-1', boot: 1, method: 'decryptKeyValue', params })).status).toBe(400)
      expect((await post('erase', { id: 'default' })).status).toBe(404)
    })
    test('stays out of the audit log, which belongs to the KeepKey', async () => {
      await post('list')
      expect(logged.filter(entry => entry.route.includes('swarm'))).toEqual([])
    })
  })

  test('turning either switch off stops every emulator', async () => {
    const source = readFileSync(new URL('../src/bun/index.ts', import.meta.url), 'utf8')
    const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
    const handlers: string[] = []
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAssignment(node) && ['setEmulatorEnabled', 'setEmulatorSwarmEnabled'].includes(node.name.getText(file)) && ts.isArrowFunction(node.initializer)) handlers.push(node.getText(file))
      ts.forEachChild(node, visit)
    }
    visit(file)
    let stops = 0
    const rpc = runInNewContext(ts.transpileModule(`({ ${handlers.join(',')} })`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText, {
      emulatorEnabled: false, process, console: { log() {} }, setSetting: db.setSetting, EMULATOR_SWARM_SETTING, stopSwarm: async () => { stops++ },
      getAppSettings: () => ({ emulator: db.getSetting('emulator_enabled'), swarm: db.getSetting(EMULATOR_SWARM_SETTING) }),
    })
    expect(await rpc.setEmulatorSwarmEnabled({ enabled: true })).toMatchObject({ swarm: '1' })
    expect(stops).toBe(0)
    expect(await rpc.setEmulatorSwarmEnabled({ enabled: false })).toMatchObject({ swarm: '0' })
    expect(stops).toBe(1)
    expect(await rpc.setEmulatorEnabled({ enabled: false })).toMatchObject({ emulator: '0' })
    expect(stops).toBe(2)
  })
})
