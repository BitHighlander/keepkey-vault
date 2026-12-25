/** Many emulators at once (docs/epic-emulator-swarm). Shared by the backend, the API and the view. */

/** Settings key. Off by default, and it needs the Emulator switch as well. */
export const EMULATOR_SWARM_SETTING = 'emulator_swarm_enabled'
export const EMULATOR_SWARM_DISABLED = 'Emulator swarm is off. Turn it on in Settings → Feature Flags.'
export const MAX_SWARM = 32

/** Public test vectors. A swarm wallet is made from one of these names or from random
 *  words, never from words someone passes in: no request can carry a real seed. */
export const SWARM_TEST_SEEDS = {
  all: 'all '.repeat(11) + 'all',
  abandon: 'abandon '.repeat(11) + 'about',
  alcohol: 'alcohol woman abuse must during monitor noble actual mixed trade anger aisle',
} as const
export type SwarmSeed = 'random' | keyof typeof SWARM_TEST_SEEDS

/** The question an emulator is waiting on. Answer it by its id. A PIN or passphrase has no text: the screen says it. */
export interface SwarmPrompt { id: number; kind: 'button' | 'pin' | 'passphrase'; title: string; body: string }
/** One confirmation page as the firmware wrote it, and what it was answered. */
export interface SwarmPage { title: string; body: string; approved: boolean }

export interface SwarmInstance {
  /** The wallet's name. One wallet runs in one emulator at a time. */
  id: string
  /** Which start of it this is. Every request names it, so a late one cannot reach a later start. 0: not running. */
  boot: number
  state: 'stopped' | 'starting' | 'ready' | 'busy' | 'stopping' | 'failed'
  error?: string
  /** What the device said when it refused the last call. Gone when the next one starts. */
  refusal?: string
  firmware?: string
  /** The firmware build it runs; null is the app's own. */
  build: string | null
  autoApprove: boolean
  /** macOS confines it: no network, no writing, no reading under /Users or on another disk, no other programs. */
  confined: boolean
  prompt: SwarmPrompt | null
  /** 256 x 64, one bit a pixel, base64: byte x + (y >> 3) * 256, bit y & 7. */
  screen: string | null
}

/** What a wallet call came to. A refusal by the device is an answer, not an error. */
export type SwarmReply =
  | { ok: true; result: unknown; pages: SwarmPage[] }
  | { ok: false; error: { code?: number; message: string }; pages: SwarmPage[] }
