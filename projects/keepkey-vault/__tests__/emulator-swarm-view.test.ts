import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { messageKey } from '../src/shared/message-key'

const read = (file: string) => readFileSync(new URL(`../src/mainview/${file}`, import.meta.url), 'utf8')

test('each answer goes to the one emulator, start and page it was given for', () => {
  const run = Bun.spawnSync([process.execPath, new URL('./support/emulator-swarm-view.tsx', import.meta.url).pathname], { cwd: new URL('../', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe' })
  if (!run.success) throw new Error(run.stderr.toString() || 'It took too long.')
  const out = JSON.parse(run.stdout.toString().trim().split('\n').at(-1)!)
  expect(out.text).toContain('2 BTC to bc1qtwo')
  // "approve", "deleted", "started" and "stopped" each come from a double click.
  expect(out.approve).toEqual([{ what: 'answer', body: { id: 'swarm-2', boot: 12, prompt: 102, approved: true } }])
  expect(out.reject).toEqual([{ what: 'answer', body: { id: 'swarm-1', boot: 11, prompt: 101, approved: false } }])
  expect(out.pin).toEqual([{ what: 'answer', body: { id: 'swarm-3', boot: 13, prompt: 103, pin: '1739' } }])
  expect(out.pinClearedForNextPrompt).toBe('')
  expect(out.auto).toEqual([{ what: 'auto-approve', body: { id: 'swarm-1', boot: 11, on: true } }])
  expect(out.deleteAsksFirst).toEqual([])
  expect(out.question).toEqual(['Delete: swarm-4', 'Cancel: swarm-4', 'Start: swarm-4', 'Delete: swarm-4'])
  // "Approve every page" comes up where Start was, on a saved and on a failed card.
  expect([out.autoGreyWhileStarting, out.autoMeantForStart]).toEqual([true, []])
  expect(out.autoAfterwards).toEqual([{ what: 'auto-approve', body: { id: 'swarm-4', boot: 0, on: true } }])
  expect(out.asksWhileItRuns).not.toContain('recovery phrase')
  expect(out.deleted).toEqual([{ what: 'erase', body: { id: 'swarm-4' } }])
  expect(out.started).toEqual(Array(3).fill({ what: 'start', body: { seed: 'all', build: 'f'.repeat(64) } }))
  expect(out.stopped).toEqual([[1, 11], [2, 12], [3, 13], [5, 15], [6, 16]].map(([n, boot]) => ({ what: 'stop', body: { id: `swarm-${n}`, boot } })))
  expect(out.secondClickOnStop).not.toContain('recovery phrase')
  expect(out.problem).toBe('swarm-9 is already running.')
  expect(out.stoppedAsAsked).toBe('')
  expect([out.noList, out.listAgain]).toEqual(['RPC request timed out: emulatorSwarm', ''])

  // A saved wallet starts on the firmware chosen above it, and the card says which one runs.
  expect(out.startedAgain).toEqual([{ what: 'start', body: { id: 'swarm-4', build: 'f'.repeat(64) } }])
  expect(out.text).toContain('v7.16.0 · last release · Waiting')
  expect(out.refused).toContain('v7.17.0 · Ready')
  expect(out.refused).toContain('Last request refused: Invalid PIN')
  expect(out.pinHint).toContain('Type the PIN itself, not its places on the pad.')
  for (const name of ['Approve every page: swarm-1', 'Continue: swarm-3', 'Cancel: swarm-3', 'Start: swarm-4', 'Delete: swarm-4', 'Close: swarm-6']) expect(out.names).toContain(name)

  // A signing card of the real KeepKey takes Enter from the whole window, so no key leaves the grid.
  expect(out.keysOutside).toEqual([])
  expect(out.focusAfterAnswer).toBe('swarm-2')
  expect(out.keysAfterClick).toEqual(['Enter'])
  expect(out.tabAbove).toEqual(['Reject', 'Continue on KeepKey', 'Reject'])
  expect(out.enterOnReject).toEqual([true, []])
  expect(out.escapeUnderCard).toEqual([0, ['Escape']])
  expect(out.focusAfterCard).toBe('swarm-2')
  expect(out.enterHeld).toEqual([true, false])
  // The rest of a PIN for an emulator never reaches the card that took the keyboard, until a pause or a click on it.
  expect([out.runsOn, out.stillTyping]).toEqual([[[false, false], []], [[false], []]])
  expect([out.afterPause, out.afterClickOnCard]).toEqual([[[true], ['4']], [[true], ['5']]])
  expect([out.tabFromLast, out.tabBack]).toEqual(['Close', 'Close: swarm-6'])
  expect([out.closed, out.escapeOutside, out.focusAfterClose]).toEqual([1, [], true])
  expect(out.closedByButton).toEqual([2, true])
  expect([out.closedForWalletConnect, out.staysForSwapField, out.closedForSwap, out.closedWhenOff]).toEqual([3, 3, 4, 5])

  expect([out.firmwareAgain, out.savedAgain]).toEqual(['f'.repeat(64), [{ what: 'start', body: { id: 'swarm-4', build: 'f'.repeat(64) } }]])
  expect(out.firmwareGone).toEqual(['', [{ what: 'start', body: { id: 'swarm-4', build: null } }]])
}, 60_000)

test('the grid outlives every screen of the real KeepKey, and one hung emulator does not leave the switch on', () => {
  const app = read('App.tsx'), settings = read('components/DeviceSettingsDrawer.tsx')
  expect(app.slice(app.indexOf('\nfunction App()'))).toContain('{swarmOpen && <EmulatorSwarm ')
  expect(app.match(/onOpenSwarm=\{onOpenSwarm\}/g)).toHaveLength(app.match(/<DeviceSettingsDrawer/g)!.length)
  expect(settings).not.toContain('<EmulatorSwarm')
  // The start-up screen lies under the grid. With the grid open, a PIN or passphrase asked for there comes up over it, and the PIN pad takes the keyboard.
  for (const text of ['const inlinePrompt = preReady && !swarmOpen', 'const inlinePassphrase = inlinePrompt && passphraseRequested', '<>{splashNav}{resizeHandles}{updateBanner}{firmwareDropZone}{passphraseOverlay}{pinOverlay}',
    'initialFocusEl={swarmOpen ? () => (document.querySelector<HTMLElement>("[data-pin-pad]") ?? undefined)! : undefined}']) expect(app).toContain(text)
  // Stopping waits 10 seconds for an emulator that hangs.
  for (const call of ['setEmulatorEnabled', 'setEmulatorSwarmEnabled']) expect(settings).toContain(`("${call}", { enabled }, 60000)`)
})

test('every text of the grid is there in every language', () => {
  const names = ['Bundled emulator', '{{version}} · bundled emulator', 'build {{id}}', 'Unverified {{what}}'] // from EmulatorIdentity.tsx
  const texts = [...names, ...[...read('components/EmulatorSwarm.tsx').matchAll(/uiText\("([^"]+)"/g)].map(match => match[1]!)]
  for (const language of readdirSync(new URL('../src/mainview/i18n/locales', import.meta.url))) {
    const have = JSON.parse(read(`i18n/locales/${language}/ui.json`))
    expect([language, texts.filter(text => !have[messageKey(text)])]).toEqual([language, []])
  }
})
