/**
 * This Desktop's one swarm: its switch, and the requests the API and the window may make.
 * Nothing here touches the connected KeepKey or the owner's own emulator wallets.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { EMULATOR_SWARM_DISABLED, EMULATOR_SWARM_SETTING } from '../shared/emulator-swarm'
import { HttpError } from './auth'
import { getSetting } from './db'
import { EmulatorSwarm, SwarmError } from './emulator-swarm'
import { swarmLibrary, swarmStore } from './emulator-swarm-store'

let swarm: EmulatorSwarm | undefined

export const emulatorSwarmEnabled = () => getSetting('emulator_enabled') === '1' && getSetting(EMULATOR_SWARM_SETTING) === '1'
export async function stopSwarm() { await swarm?.stopAll() }
export function killSwarm() { swarm?.killAll() }

function open(): EmulatorSwarm {
  // A packaged app keeps the emulator's program beside its library; a checkout has it here.
  const packaged = join(import.meta.dir, '../emulator/child.ts')
  return swarm ??= new EmulatorSwarm({
    childFile: existsSync(packaged) ? packaged : join(import.meta.dir, 'emulator-child.ts'),
    store: swarmStore(),
    library: build => swarmLibrary(import.meta.dir, build),
  })
}

/** One request. `body` comes from outside and is checked where it is used. */
export async function swarmRequest(what: string, body: any): Promise<unknown> {
  if (!emulatorSwarmEnabled()) throw new HttpError(403, EMULATOR_SWARM_DISABLED)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object.')
  const { id, boot } = body
  const it = open()
  try {
    switch (what) {
      case 'list': return { instances: it.list() }
      case 'start': return await it.start(body)
      case 'status': return it.get(id, boot)
      case 'call': return await it.call(id, boot, body.method, body.params)
      case 'wire':
        if (typeof body.data !== 'string' || !/^([0-9a-f]{2})*$/i.test(body.data)) throw new HttpError(400, 'data is the message body in hex.')
        return await it.wire(id, boot, body.type, Buffer.from(body.data, 'hex'))
      case 'answer': await it.answer(id, boot, body.prompt, body); return it.get(id, boot)
      case 'auto-approve': it.autoApprove(id, boot, body.on); return it.get(id, boot)
      case 'stop': await it.stop(id, boot); return { ok: true }
      case 'erase': it.erase(id); return { ok: true }
      default: throw new HttpError(404, 'Not found')
    }
  } catch (error) {
    throw error instanceof SwarmError ? new HttpError(error.status, error.message) : error
  }
}

/** POST /emulator/swarm/<what>, for scripts. Bytes in an answer are hex. */
export async function swarmRoute(what: string, req: Request): Promise<{ status: number; body: string }> {
  try {
    const answer = await swarmRequest(what, await req.json().catch(() => undefined))
    // A Buffer has turned itself into JSON by the time a replacer sees it, so look at the original.
    const hex = function (this: any, key: string, value: unknown) { return this[key] instanceof Uint8Array ? Buffer.from(this[key]).toString('hex') : value }
    return { status: 200, body: JSON.stringify(answer, hex) }
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    if (status === 500) console.error('[swarm]', error)
    return { status, body: JSON.stringify({ error: (error as Error).message }) }
  }
}
