/**
 * One emulator, one process. KeepKey Desktop starts this file with Bun and talks to
 * it over the process pipe only. It is given a library path, the hash that library
 * must have, and one decrypted wallet image; it never sees the key that encrypts it.
 *
 * Shipped as is (electrobun.config.ts copies it), so it imports nothing of ours.
 */
import { dlopen, FFIType, ptr } from 'bun:ffi'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

type Order =
  | { t: 'boot'; library: string; sha256: string; flash: Uint8Array }
  | { t: 'write'; iface: 0 | 1; data: Uint8Array }
  | { t: 'save' } | { t: 'stop' }

const { i32, u64, ptr: pointer } = FFIType
const open = (path: string) => dlopen(path, {
  kkemu_init: { args: [pointer, u64], returns: i32 }, kkemu_start: { args: [], returns: i32 },
  kkemu_shutdown: { args: [], returns: FFIType.void }, kkemu_write: { args: [pointer, u64, i32], returns: i32 },
  kkemu_read: { args: [pointer, u64, i32], returns: i32 }, kkemu_pop_frame: { args: [pointer], returns: i32 },
  kkemu_trylock: { args: [], returns: i32 }, kkemu_unlock: { args: [], returns: FFIType.void },
}).symbols

const send = (message: unknown) => { process.send!(message) }
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
let emulator: ReturnType<typeof open> | undefined
let flash: Uint8Array
let saved = ''
let quickUntil = 0

function boot(order: Extract<Order, { t: 'boot' }>) {
  if (digest(new Uint8Array(readFileSync(order.library))) !== order.sha256) throw new Error('The emulator library is not the one that was chosen.')
  emulator = open(order.library)
  if (digest(new Uint8Array(readFileSync(order.library))) !== order.sha256) throw new Error('The emulator library changed while it was loading.')
  flash = new Uint8Array(order.flash) // the firmware writes here for as long as this process lives
  order.flash.fill(0)
  saved = digest(flash)
  if (emulator.kkemu_init(ptr(flash), flash.length) !== 0) throw new Error('The emulator did not start with this wallet.')
  if (emulator.kkemu_start() !== 0) throw new Error('The emulator did not start.')
  relay()
  send({ t: 'up' })
}

/** Firmware output to Desktop. Quick for a second after any traffic, else 20 times a second. */
function relay() {
  if (!emulator) return
  const packet = new Uint8Array(64)
  const frame = new Uint8Array(2048)
  let moved = false
  for (const iface of [0, 1] as const) {
    while (emulator.kkemu_read(ptr(packet), 64, iface) > 0) { send({ t: 'read', iface, data: packet.slice() }); moved = true }
  }
  let drawn = false
  while (emulator.kkemu_pop_frame(ptr(frame))) drawn = true
  if (drawn) send({ t: 'screen', data: frame })
  if (moved) quickUntil = Date.now() + 1000
  setTimeout(relay, Date.now() < quickUntil ? 2 : 50)
}

/** The image, if it changed since the last save. The lock keeps the firmware from writing it meanwhile. */
async function save() {
  while (emulator && emulator.kkemu_trylock() !== 1) await Bun.sleep(5)
  if (!emulator) return // stopped meanwhile: the last image has been sent
  const now = digest(flash)
  const copy = now === saved ? undefined : flash.slice()
  emulator.kkemu_unlock()
  saved = now
  send({ t: 'flash', data: copy })
}

process.on('message', async (order: Order) => {
  try {
    if (order.t === 'boot') boot(order)
    else if (order.t === 'write') {
      quickUntil = Date.now() + 1000
      if (emulator!.kkemu_write(ptr(order.data), 64, order.iface) !== 0) throw new Error('The emulator stopped taking messages.')
    } else if (order.t === 'save') await save()
    else {
      emulator!.kkemu_shutdown() // ends a waiting prompt and writes the wallet back to the image
      emulator = undefined
      send({ t: 'flash', data: flash.slice(), last: true })
      flash.fill(0)
    }
  } catch (error) { send({ t: 'error', message: (error as Error).message }) }
})
process.on('disconnect', () => process.exit(0)) // Desktop is gone
