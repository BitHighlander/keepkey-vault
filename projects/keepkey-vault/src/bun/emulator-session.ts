/**
 * Starting a saved emulator wallet on a chosen firmware build.
 *
 * Firmware build and wallet are separate selections (a seed is not tied to the
 * firmware it was made on), so the start screen shows and sets both, and a
 * start runs exactly what it showed: the wallet clicked, on the firmware shown
 * beside it. A build that can't start is refused before the running emulator
 * is touched, and a build is chosen for good only once it runs the wallet.
 *
 * Also here: putting another recovery phrase on the running wallet.
 */
import { validateMnemonic } from 'bip39'
import { homedir } from 'os'
import { saveMnemonic, validateFlashName } from './emulator-keychain'
import {
  clearSelectedEmulatorBuild, emulatorBuildFlashName, recordEmulatorBuildVersion, resolveEmulatorWalletName,
  selectEmulatorBuild, selectEmulatorWallet, selectedEmulatorBuild, selectedEmulatorWallet, tryEmulatorBuild, type SelectedEmulatorLibrary,
} from './emulator-library'
import { newEmulatorWalletNameError } from '../shared/emulatorWallets'
import type { EmulatorRunningBuild, EmulatorStatus } from '../shared/types'

export interface EmulatorSessionDeps {
  getEmulatorStatus(): EmulatorStatus
  getActiveFlashName(): string
  /** The running firmware's version as the engine read it, if it has. */
  firmwareVersion?(): string | undefined
  stopEmulator(): unknown
  initEmulator(name: string): EmulatorStatus | Promise<EmulatorStatus>
  /** From now on the wallet's own files stay as they are, until what this returns says whether the change counts (emulator.ts). */
  replaceWallet(name: string): (counts: boolean) => Promise<void>
  /** Whether the firmware changed the wallet as it opened it just now. Nothing of that is on disk yet. */
  walletRewritten(): boolean
  openWindow(): void
  closeWindow(): void
  connectEmulator(): Promise<void>
  disconnectEmulator(): void
  listFlashImages(): string[]
  /** The firmware the next start loads, with this app's library paths. */
  library(): SelectedEmulatorLibrary
  /** Builds a start may pick (listEmulatorBuilds). */
  builds(): Array<{ id: string }>
  home?: string
}

/** The wallet that is running, or about to. */
export function currentWallet(deps: Pick<EmulatorSessionDeps, 'getEmulatorStatus' | 'getActiveFlashName'>): string | null {
  return ['starting', 'running'].includes(deps.getEmulatorStatus().state) ? deps.getActiveFlashName() : null
}

/** One that crashed says so in the status; what the caller caught is only the read it cut off. */
function reason(deps: Pick<EmulatorSessionDeps, 'getEmulatorStatus'>, caught: unknown): unknown {
  const { state, error } = deps.getEmulatorStatus()
  return state === 'error' && error ? new Error(error) : caught
}

type StartParams = { name: string; buildId?: string | null; allowBuildWallet?: boolean }
let turn: Promise<unknown> = Promise.resolve()
/** The stops someone asked for. A start that one of them cut off puts nothing in its place. */
let stops = 0
/** The seed that is being put on a wallet. Whoever ends that emulator waits `over` it, and says what runs next. */
let loading: { name: string; over: Promise<unknown>; cutOff?: boolean } | undefined

type Ending = Pick<EmulatorSessionDeps, 'closeWindow' | 'disconnectEmulator' | 'stopEmulator'>
async function end(deps: Ending): Promise<void> {
  deps.closeWindow()
  deps.disconnectEmulator()
  await deps.stopEmulator()
}
async function endAll(deps: Ending): Promise<void> {
  if (loading) loading.cutOff = true
  await end(deps)
  await loading?.over // the wallet is as it was before
}

/** Stop the emulator because someone asked for it: also one that is still starting, and every start that waits. */
export async function stopEmulatorWallet(deps: Ending): Promise<void> {
  stops++
  await endAll(deps)
}

/**
 * `buildId`: undefined keeps the selected build; null is the bundled (or
 * user-installed) library. The old connection is not waited on: disconnecting
 * the engine and stopping the emulator end its pending reads, a PIN prompt's
 * included, within one poll (emulator-transport.ts closedReason).
 *
 * A failed start leaves things as they were: the build selection stays, and the
 * wallet that was running is started again on it.
 * One start at a time: a second one waits, then switches away from what the first started.
 * `allowBuildWallet`: a build change may open (create) that build's own
 * "build-<id>" wallet when no wallet is running or selected (first use).
 */
export function startEmulatorWallet(deps: EmulatorSessionDeps, params: StartParams): Promise<EmulatorStatus> {
  const asked = stops
  const notStopped = () => { if (stops !== asked) throw new Error('The emulator was stopped.') }
  const mine = turn.then(() => startWallet(deps, params, notStopped)).finally(() => tryEmulatorBuild())
    .catch(error => { notStopped(); throw error }) // not what the stop cut off
  turn = mine.catch(() => {})
  return mine
}

async function startWallet(deps: EmulatorSessionDeps, params: StartParams, notStopped: () => void): Promise<EmulatorStatus> {
  notStopped()
  const home = deps.home ?? homedir()
  const name = validateFlashName(params.name)
  const previousBuild = selectedEmulatorBuild(home)
  const targetBuild = params.buildId === undefined ? previousBuild : params.buildId
  const saved = deps.listFlashImages()
  if (!saved.includes(name)) {
    const selectedWallet = selectedEmulatorWallet(home)
    if (selectedWallet === name) throw new Error(`Saved emulator wallet "${name}" is missing. Select an existing wallet.`)
    const buildWallet = name === (targetBuild ? emulatorBuildFlashName(targetBuild) : 'default')
    const firstUseFallback = buildWallet && !selectedWallet && (!saved.length || params.allowBuildWallet === true)
    if (!firstUseFallback) {
      const problem = newEmulatorWalletNameError(name, saved)
      if (problem) throw new Error(`Cannot create emulator wallet: ${problem}`)
    }
  }

  const changeBuild = targetBuild !== previousBuild
  if (changeBuild && targetBuild !== null && !deps.builds().some(build => build.id === targetBuild)) {
    throw new Error('Emulator build is not installed')
  }
  const select = (id: string | null) => {
    tryEmulatorBuild()
    if (selectedEmulatorBuild(home) === id) return
    if (id) selectEmulatorBuild(id, home); else clearSelectedEmulatorBuild(home)
  }
  if (changeBuild) tryEmulatorBuild(targetBuild)
  // Before anything stops: a start that can't happen leaves the running emulator alone.
  const library = deps.library()
  if (library.problem) throw new Error(library.problem)

  const previousWallet = loading?.name ?? currentWallet(deps)
  if (previousWallet) await endAll(deps)
  let ended: ReturnType<typeof deps.replaceWallet> | undefined
  try {
    notStopped()
    // Newer firmware rewrites a wallet as it opens it, and older firmware cannot read that any more.
    if (changeBuild && saved.includes(name)) ended = deps.replaceWallet(name)
    const status = await deps.initEmulator(name)
    // It may also be newer because it came with an update of Desktop, or was chosen for another wallet.
    if (!ended && deps.walletRewritten()) try { ended = deps.replaceWallet(name) } catch (error) {
      console.warn(`[emulator] No copy of "${name}":`, (error as Error)?.message) // a full disk: nothing is written over it either
    }
    notStopped()
    if (status.state !== 'running') throw new Error(status.error || 'Emulator failed to start')
    deps.openWindow()
    await deps.connectEmulator()
    notStopped()
    select(targetBuild)
    await ended?.(true)
  } catch (failed) {
    const why = reason(deps, failed)
    // Never leave a different firmware or wallet running than the selections say.
    await endAll(deps)
    await ended?.(false)
    select(previousBuild)
    if (previousWallet) {
      try {
        notStopped()
        const restored = await deps.initEmulator(previousWallet)
        notStopped()
        if (restored.state === 'running') { deps.openWindow(); await deps.connectEmulator() }
      } catch (restoreError) {
        console.error('[emulator] Could not restart the previous wallet:', (restoreError as Error)?.message)
      }
    }
    throw why
  }
  selectEmulatorWallet(name, home)
  return deps.getEmulatorStatus()
}

/** Settings' build select: run the wallet that is running (or the saved one) on
 *  another build. Same path, refusals and restore as a start from the picker. */
export async function activateEmulatorBuild(deps: EmulatorSessionDeps, id: string | null): Promise<{ status: EmulatorStatus; flashName: string }> {
  const home = deps.home ?? homedir()
  const flashName = resolveEmulatorWalletName({ running: currentWallet(deps), buildId: id, home })
  const status = await startEmulatorWallet(deps, { name: flashName, buildId: id, allowBuildWallet: true })
  const version = deps.firmwareVersion?.()
  if (id && version && /^\d+\.\d+\.\d+$/.test(version)) recordEmulatorBuildVersion(id, version, home)
  return { status, flashName }
}

/** What loading a seed needs besides the session: the engine, and index.ts's modules (this file imports none that need a window). */
export interface EmulatorSeedDeps extends EmulatorSessionDeps {
  engine: {
    isEmulator: boolean
    getCachedFeaturesSnapshot(): { initialized?: boolean; deviceId?: string } | null
    wipeDevice(confirm: (wipe: () => Promise<unknown>) => Promise<unknown>): Promise<unknown>
    loadDevice(seed: EmulatorSeed & { skipRefresh: true }): Promise<void>
    applySettings(settings: { label: string; skipRefresh: true }): Promise<void>
    getEmulatorMnemonic(): Promise<string | null>
  }
  emulator: Pick<typeof import('./emulator'), 'flushRingBuffers' | 'getEmulatorInstance' | 'saveEmulatorState'>
  db: Pick<typeof import('./db'), 'deleteDeviceSnapshot' | 'deleteEmulatorWalletMeta' | 'getAllEmulatorWalletMeta' | 'saveEmulatorWalletMeta'>
  /** Answers the pages of a setup operation. */
  confirm(operation: () => Promise<unknown>): Promise<unknown>
}
export interface EmulatorSeed {
  mnemonic: string; pin?: string; passphrase?: boolean; label?: string
  /** The wallet that may go for it, as whoever asked was told. Without this it takes a wallet without a seed, like a KeepKey. */
  replaces?: string
}

/** A wipe now would only reach the new seed, and the old wallet would be put back. */
export function refuseWhileSeedLoads(): void {
  if (loading) throw new Error('A new recovery phrase is being put on this wallet. Confirm its words or close the emulator window, then wipe.')
}

/**
 * Put another recovery phrase on the running wallet: the wizard's and Settings' new seed, and
 * an import. If anything fails, from firmware that refuses to a crash or a stop, the wallet is
 * as it was: its image, its saved phrase, its entry in the list.
 * `last`: what must work too before the new wallet counts, such as showing its words.
 */
export async function loadEmulatorSeed(deps: EmulatorSeedDeps, seed: EmulatorSeed, last?: () => Promise<unknown>): Promise<void> {
  const { engine, emulator, db } = deps
  const mnemonic = seed.mnemonic.trim().toLowerCase().split(/\s+/).join(' ')
  // The firmware would say so too, but only once the old wallet is wiped.
  if (!validateMnemonic(mnemonic)) throw new Error('This is not a valid recovery phrase. Check the spelling and the order of the words.')

  const name = deps.getActiveFlashName()
  /** Nothing is wiped or loaded but the wallet this began with. */
  const stillThere = () => {
    if (!engine.isEmulator || !emulator.getEmulatorInstance() || deps.getActiveFlashName() !== name) throw new Error(`The emulator is not running "${name}" any more.`)
  }
  stillThere()
  const loaded = () => engine.getCachedFeaturesSnapshot()?.initialized
  if (seed.replaces ? seed.replaces !== name : loaded()) throw new Error(`"${seed.replaces ?? name}" ${seed.replaces ? 'is not the wallet that is running' : 'holds a wallet already'}.`)
  await emulator.saveEmulatorState()
  stillThere()
  const known = db.getAllEmulatorWalletMeta().find(wallet => wallet.name === name)
  const ended = deps.replaceWallet(name)
  const over = Promise.withResolvers<void>()
  const mine = loading = { name, over: over.promise, cutOff: false }
  let why: unknown
  try {
    if (loaded()) {
      await engine.wipeDevice(async wipe => {
        await deps.confirm(() => { stillThere(); return wipe() })
        saveMnemonic(name, mnemonic) // the engine reconnects now, and loads the saved phrase into a blank wallet
      })
    }
    if (!loaded()) {
      await deps.confirm(() => { stillThere(); return engine.loadDevice({ ...seed, mnemonic, skipRefresh: true }) })
      saveMnemonic(name, mnemonic)
    }
    if (seed.label) {
      await deps.confirm(() => engine.applySettings({ label: seed.label!, skipRefresh: true }))
        .catch(error => console.warn('[emulator] Label not set:', (error as Error)?.message))
    }
    emulator.flushRingBuffers()
    await deps.connectEmulator()
    // Whoever writes the words down must be able to rely on them. The debug read can hang.
    const held = await Promise.race([engine.getEmulatorMnemonic(), Bun.sleep(3000)])
    if (held?.trim() !== mnemonic) throw new Error(held ? 'The emulator holds another recovery phrase than the one it was given.' : 'The emulator did not confirm its recovery phrase.')
    await last?.()
    stillThere()
    if (!loaded()) throw new Error(`The new recovery phrase was wiped from "${name}" before it counted.`)
    await ended(true)
    return
  } catch (failed) {
    why = reason(deps, failed)
    console.error(`[emulator] Loading a seed into "${name}" failed, going back to the wallet as it was:`, (why as Error)?.message)
    const failedId = engine.isEmulator ? engine.getCachedFeaturesSnapshot()?.deviceId : undefined // never a KeepKey's
    await end(deps)
    await ended(false)
    try {
      if (known) db.saveEmulatorWalletMeta(name, known.label, known.deviceId, known.firmwareVersion, known.channel)
      else db.deleteEmulatorWalletMeta(name)
      if (failedId && failedId !== known?.deviceId) db.deleteDeviceSnapshot(failedId)
    } catch (error) { console.error(`[emulator] The list still says something else about "${name}":`, (error as Error)?.message) } // a full disk
  } finally {
    loading = undefined
    over.resolve()
  }
  if (!mine.cutOff) await startEmulatorWallet(deps, { name }).catch(again => console.error(`[emulator] Could not restart "${name}":`, (again as Error)?.message))
  throw why
}

/**
 * Delete a saved emulator wallet. The seed picker's list can be stale, so the
 * running wallet is refused unless the caller stops it (Settings' "Delete
 * Flash", which says so). Checked again after `prepare` awaits: the wallet may
 * have been started meanwhile.
 */
export async function deleteEmulatorWallet(deps: {
  isRunning(name: string): boolean
  /** Work that must see the wallet's metadata before it goes (monitoring); may await. */
  prepare(name: string): Promise<void>
  stopRunning(): Promise<unknown>
  erase(name: string): void
}, params: { name: string; stopIfRunning?: boolean }): Promise<void> {
  const refuse = () => {
    const running = deps.isRunning(params.name) || loading?.name === params.name
    if (running && params.stopIfRunning !== true) throw new Error(`"${params.name}" is running. Stop the emulator before deleting it.`)
    return running
  }
  refuse()
  await deps.prepare(params.name)
  // Stop it first so shutdown doesn't re-save the flash about to be deleted.
  while (refuse()) await deps.stopRunning()
  deps.erase(params.name)
}

/** What the running emulator is, for the EMU badge: the wallet it loaded and the
 *  build it loaded (recorded at start, not re-resolved from today's selection). */
export function runningEmulatorIdentity(input: {
  flashName: string
  /** The device label from Features, or the one saved for this wallet. */
  label?: string | null
  loaded: SelectedEmulatorLibrary | null
  /** The running firmware's own version, when the engine has read it. */
  firmwareVersion?: string | null
}): Pick<EmulatorStatus, 'wallet' | 'build'> {
  const build: EmulatorRunningBuild = { id: input.loaded?.id ?? null }
  const version = input.firmwareVersion || input.loaded?.version
  if (version) build.version = version
  if (input.loaded?.label) build.label = input.loaded.label
  if (input.loaded?.research) build.research = true
  return { wallet: { name: input.flashName, ...(input.label ? { label: input.label } : {}) }, build }
}
