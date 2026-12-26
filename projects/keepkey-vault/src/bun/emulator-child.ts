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
  | { t: 'flush' } | { t: 'save' } | { t: 'stop' }

const { i32, u64, ptr: pointer } = FFIType
const open = (path: string) => dlopen(path, {
  kkemu_init: { args: [pointer, u64], returns: i32 }, kkemu_start: { args: [], returns: i32 },
  kkemu_write: { args: [pointer, u64, i32], returns: i32 }, kkemu_read: { args: [pointer, u64, i32], returns: i32 },
  kkemu_pop_frame: { args: [pointer], returns: i32 },
  kkemu_trylock: { args: [], returns: i32 }, kkemu_unlock: { args: [], returns: FFIType.void },
}).symbols

// A process group of its own. KeepKey Desktop freezes this process while a page waits
// (emulator-swarm.ts); if Desktop dies meanwhile, macOS wakes and ends a frozen group
// that has lost its parent. In Desktop's own group it would stay frozen for good.
if (process.platform === 'darwin') dlopen('libSystem.B.dylib', { setpgid: { args: [i32, i32], returns: i32 } }).symbols.setpgid(0, 0)

const send = (message: unknown) => { process.send!(message) }
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
let emulator: ReturnType<typeof open>
let flash: Uint8Array
let saved = ''
const packet = new Uint8Array(64)
const frame = new Uint8Array(2048)
let quickUntil = 0
const waiting: { iface: 0 | 1; data: Uint8Array }[] = []

function boot(order: Extract<Order, { t: 'boot' }>) {
  if (digest(new Uint8Array(readFileSync(order.library))) !== order.sha256) throw new Error('The emulator library is not the one that was chosen.')
  emulator = open(order.library)
  if (digest(new Uint8Array(readFileSync(order.library))) !== order.sha256) throw new Error('The emulator library changed while it was loading.')
  flash = new Uint8Array(order.flash) // the firmware writes here for as long as this process lives
  order.flash.fill(0)
  saved = digest(flash)
  if (emulator.kkemu_init(ptr(flash), flash.length) !== 0) throw new Error('The emulator did not start with this wallet.')
  // Firmware rewrites a wallet of an older format, and blanks one it cannot read. Desktop looks which it was.
  const opened = digest(flash) === saved ? undefined : flash.slice()
  if (emulator.kkemu_start() !== 0) throw new Error('The emulator did not start.')
  relay()
  send({ t: 'up', testRoot: readsTestRoot(order.library), flash: opened })
}

/** Whether kkemu_init takes a ClearSign root from KK_CLEARSIGN_TEST_ROOT: only a DEBUG_LINK multi-coin build has this loader. */
function readsTestRoot(library: string): boolean {
  try { return !!dlopen(library, { clearsign_root_load_test_root_from_env: { args: [], returns: FFIType.bool } }) } catch { return false }
}

/** Desktop's messages to the firmware, in order. It has room for 127 reports; a longer message waits here. */
function feed() {
  while (waiting.length && emulator.kkemu_write(ptr(waiting[0].data), 64, waiting[0].iface) === 0) waiting.shift()
}

/** Firmware output to Desktop. Quick for a second after any traffic, else 20 times a second. */
function relay() {
  feed()
  // The debug pipe is read first and sent last, so an answer on it never overtakes what the firmware said before it.
  const debug: Uint8Array[] = []
  while (emulator.kkemu_read(ptr(packet), 64, 1) > 0) debug.push(packet.slice())
  let moved = debug.length > 0
  while (emulator.kkemu_read(ptr(packet), 64, 0) > 0) { send({ t: 'read', iface: 0, data: packet.slice() }); moved = true }
  for (const data of debug) send({ t: 'read', iface: 1, data })
  for (let n = 0; n < 64 && emulator.kkemu_pop_frame(ptr(frame)); n++) send({ t: 'screen', data: frame.slice() })
  if (moved) quickUntil = Date.now() + 1000
  setTimeout(relay, Date.now() < quickUntil ? 2 : 50)
}

/**
 * A whole copy of the image. The lock keeps the firmware from writing it meanwhile, but the firmware
 * holds that lock itself while a page or the wait after a wrong PIN is on the screen. It writes for
 * microseconds, so then two equal copies a moment apart will do: they are what a KeepKey has when
 * its cable is pulled, and its storage is made for that.
 */
async function image(): Promise<Uint8Array> {
  for (let n = 0; n < 20; n++) {
    if (emulator.kkemu_trylock() === 1) {
      const copy = flash.slice()
      emulator.kkemu_unlock()
      return copy
    }
    await Bun.sleep(5)
  }
  for (let copy = flash.slice(); ;) {
    await Bun.sleep(20)
    const next = flash.slice()
    if (Buffer.compare(copy, next) === 0) return next
    copy = next
  }
}

/** Send the image, if it changed since the last save. The last one always goes. */
async function save(last = false) {
  const copy = await image(), now = digest(copy)
  send({ t: 'flash', data: now === saved && !last ? undefined : copy, last })
  saved = now
}

process.on('message', async (order: Order) => {
  try {
    if (order.t === 'boot') boot(order)
    else if (order.t === 'write') {
      quickUntil = Date.now() + 1000
      waiting.push(order)
      feed()
    } else if (order.t === 'flush') {
      // Everything the firmware has said so far is dropped. Desktop drops what is still in the pipe.
      while (emulator.kkemu_read(ptr(packet), 64, 0) > 0 || emulator.kkemu_read(ptr(packet), 64, 1) > 0) { /* dropped */ }
      send({ t: 'flushed' })
    } else await save(order.t === 'stop') // Desktop ends this process once it has the last one
  } catch (error) { send({ t: 'error', message: (error as Error).message }) }
})
process.on('disconnect', () => process.exit(0)) // Desktop is gone
