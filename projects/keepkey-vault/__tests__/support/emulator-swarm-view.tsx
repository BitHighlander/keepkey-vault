import { JSDOM } from 'jsdom'
import { mock } from 'bun:test'
import { EMULATOR_SWARM_DISABLED } from '../../src/shared/emulator-swarm'
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage']) (globalThis as any)[key] = key === 'window' ? dom.window : (dom.window as any)[key]
;(window as any).matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
;(dom.window as any).HTMLCanvasElement.prototype.getContext = () => null
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
// jsdom has no layout: every control is visible, and `above` lies on top in the middle of the window, else the grid.
let above: Element | null = null
;(document as any).elementFromPoint = () => above ?? document.querySelector('[role=dialog]')
;(dom.window as any).HTMLElement.prototype.getClientRects = () => [{}]
// Two clicks within half a second are a double click. The clock stands still, and later() moves it on.
let clock = Date.now(); Date.now = () => clock
const later = () => { clock += 500 }

const owned = 'f'.repeat(64)
const base = { build: null, autoApprove: false, confined: true, screen: null, firmware: '7.17.0' }
const page = (id: number, body: string) => ({ id, kind: 'button', title: 'Send', body })
let instances: any[] = [
  { ...base, id: 'swarm-1', boot: 11, state: 'busy', prompt: page(101, '1 BTC to bc1qone') },
  { ...base, id: 'swarm-2', boot: 12, state: 'busy', prompt: page(102, '2 BTC to bc1qtwo'), firmware: '7.16.0', build: owned },
  { ...base, id: 'swarm-3', boot: 13, state: 'busy', prompt: { id: 103, kind: 'pin', title: '', body: '' } },
  { ...base, id: 'swarm-4', boot: 0, state: 'stopped', prompt: null },
  { ...base, id: 'swarm-5', boot: 15, state: 'ready', prompt: null, refusal: 'Invalid PIN' },
  { ...base, id: 'swarm-6', boot: 16, state: 'failed', prompt: null, error: 'It stopped answering.' },
]
const sent: any[] = []
let refuse = '', noList = '', builds = [{ id: owned, version: '7.16.0', label: 'last release' }]
const pushed: Record<string, (payload?: any) => void> = {}
mock.module('../../src/mainview/lib/rpc', () => ({ onRpcMessage: (name: string, take: (payload?: any) => void) => { pushed[name] = take; return () => {} }, rpcRequest: async (method: string, params: any) => {
  if (method === 'emulatorListBuilds') return { builds, selected: null, next: { id: null } }
  if (params.what === 'list') { if (noList) throw new Error(noList); return { instances: [...instances] } }
  sent.push(params)
  if (refuse) throw new Error(refuse)
  return {}
} }))
const React = await import('react'); const { act } = React
const { createRoot } = await import('react-dom/client')
const { ChakraProvider, defaultSystem } = await import('@chakra-ui/react')
await import('../../src/mainview/i18n/index')
const { EmulatorSwarm } = await import('../../src/mainview/components/EmulatorSwarm')
let closed = 0
const settings = document.body.appendChild(document.createElement('button')); settings.focus()
const outside: string[] = []; document.addEventListener('keydown', event => { outside.push(event.key) }) // as a signing card of the real KeepKey listens
const root = createRoot(document.body.appendChild(document.createElement('div')))
const open = (key: number) => act(async () => { root.render(<ChakraProvider value={defaultSystem}><EmulatorSwarm key={key} onClose={() => { closed++ }} /></ChakraProvider>) })
await open(1)

const find = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLElement>('button,input,select')].find(node => node.getAttribute('aria-label') === label || node.textContent?.trim() === label)!
const card = (id: string) => document.querySelector(`[data-emulator="${id}"]`)!
const click = async (node: HTMLElement) => { await act(async () => { node.click() }) }
const type = async (node: HTMLElement, value: string) => { await act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value)
  node.dispatchEvent(new dom.window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
}) }
const take = () => sent.splice(0)
/** True when the key does what it normally does. */
const press = async (key: string, more = {}) => { let does = true; await act(async () => { does = document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, ...more, bubbles: true, cancelable: true })) }); return does }
const focus = () => { const at = document.activeElement as HTMLElement; return at.getAttribute('aria-label') ?? at.dataset.emulator ?? at.textContent }
const alert = () => document.querySelector('[role=alert]')?.textContent ?? ''
const poll = async (next: any[]) => { instances = next; await act(async () => { await Bun.sleep(320) }) }
const one = (id: string, change: any) => instances.map(it => it.id === id ? { ...it, ...change } : it)
const out: Record<string, any> = {}

out.text = card('swarm-2').textContent
out.refused = card('swarm-5').textContent
out.names = [...document.querySelectorAll('[data-emulator] :is(button,input)')].map(node => node.getAttribute('aria-label'))
await click(find('Approve on swarm-2')); await click(find('Approve on swarm-2')); out.approve = take()
await click(find('Reject on swarm-1')); out.reject = take()

await type(find('PIN: swarm-3'), '1739')
await click(find('Continue', card('swarm-3'))); out.pin = take(); out.pinHint = card('swarm-3').textContent
await poll(one('swarm-3', { prompt: { id: 104, kind: 'pin', title: '', body: '' } }))
out.pinClearedForNextPrompt = (find('PIN: swarm-3') as HTMLInputElement).value

later()
await click(card('swarm-1').querySelector('input[type=checkbox]') as HTMLElement); out.auto = take()

await click(find('Delete', card('swarm-4'))); out.deleteAsksFirst = take()
out.question = [...card('swarm-4').querySelectorAll('button')].map(node => node.getAttribute('aria-label'))
const every = (id: string) => find(`Approve every page: ${id}`) as HTMLInputElement
await poll(one('swarm-4', { state: 'starting' })); out.autoGreyWhileStarting = every('swarm-4').disabled
await poll(one('swarm-4', { state: 'ready' }).map(it => it.id === 'swarm-6' ? { ...it, state: 'ready', error: undefined } : it)); out.asksWhileItRuns = card('swarm-4').textContent
later(); await click(every('swarm-4')); await click(every('swarm-6')); out.autoMeantForStart = take()
later(); await click(every('swarm-4')); out.autoAfterwards = take()
later(); await poll(one('swarm-6', { state: 'failed', error: 'It stopped answering.' }))
await poll(one('swarm-4', { state: 'stopped' }))
await click(find('Delete', card('swarm-4'))); await click(find('Delete', card('swarm-4'))); await click(find('Approve on swarm-2')); out.deleted = take()

later()
await type(find('How many emulators'), '3'); await type(find('Recovery phrase'), 'all'); await type(find('Emulator firmware'), owned)
const start = document.querySelector<HTMLElement>('form button[type=submit]')!
await click(start); await click(start); out.started = take()
await click(find('Stop all')); await click(find('Stop all')); out.stopped = take()
await poll(one('swarm-1', { state: 'stopped', prompt: null })); await click(find('Delete', card('swarm-1'))); out.secondClickOnStop = card('swarm-1').textContent

later()
refuse = 'swarm-9 is already running.'
await click(find('Start', card('swarm-4'))); out.problem = alert(); out.startedAgain = take()
later()
refuse = 'swarm-4 was stopped.'
await click(find('Start', card('swarm-4'))); out.stoppedAsAsked = alert(); take()
noList = 'RPC request timed out: emulatorSwarm'; await poll(instances); out.noList = alert()
noList = ''; await poll(instances); out.listAgain = alert()

// A card of the real KeepKey over the grid: a key belongs to it only after a click on it, or Tab into it.
above = document.body.appendChild(document.createElement('div')); above.setAttribute('data-signing-overlay', '')
above.innerHTML = '<button>Reject</button><button>Continue on KeepKey</button>'
find('PIN: swarm-3').focus(); await press('Enter')
await press('Escape'); out.escapeUnderCard = [closed, outside.splice(0)]
find('Approve on swarm-2').focus(); await poll(one('swarm-2', { prompt: null })); out.focusAfterAnswer = focus(); await press('Enter')
find('Stop swarm-2').focus(); find('Stop swarm-2').blur(); later(); later(); await press('Enter') // a button that went grey
out.keysOutside = outside.splice(0)
await act(async () => { above!.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true })) }); (document.activeElement as HTMLElement).blur(); await press('Enter'); out.keysAfterClick = outside.splice(0)
find('Stop swarm-2').focus(); out.tabAbove = []; for (let i = 0; i < 3; i++) { await press('Tab'); out.tabAbove.push(focus()) }
out.enterOnReject = [await press('Enter'), outside.splice(0)]
above.remove(); above = null; await poll(instances); out.focusAfterCard = focus()
find('PIN: swarm-3').focus(); out.enterHeld = [await press('Enter'), await press('Enter', { repeat: true })]

// A PIN or passphrase card takes the keyboard by itself, also in the middle of a word.
above = document.body.appendChild(document.createElement('div')); above.setAttribute('role', 'dialog'); const field = above.appendChild(document.createElement('input'))
const typing = async (...keys: string[]) => { const did = []; for (const key of keys) did.push(await press(key)); return [did, outside.splice(0)] }
await press('1'); field.focus(); out.runsOn = await typing('7', 'Enter'); later(); await typing('3'); later(); out.stillTyping = await typing('3')
later(); later(); out.afterPause = await typing('4')
find('PIN: swarm-3').focus(); await press('1'); above.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true })); field.focus(); out.afterClickOnCard = await typing('5')
above.remove(); above = null

find('Close: swarm-6').focus(); await press('Tab'); out.tabFromLast = focus(); await press('Tab', { shiftKey: true }); out.tabBack = focus()
await press('Escape'); out.closed = closed; out.escapeOutside = outside.splice(0); out.focusAfterClose = document.activeElement === settings
find('PIN: swarm-3').focus(); await click(find('Close')); out.closedByButton = [closed, document.activeElement === settings]
pushed['wc-pair-request'](); out.closedForWalletConnect = closed
pushed['swap-cmd']({ kind: 'set' }); out.staysForSwapField = closed; pushed['swap-cmd']({ kind: 'open' }); out.closedForSwap = closed
// Opened again: the same firmware, or the app's own when that build is gone.
const chosen = () => (find('Emulator firmware') as HTMLSelectElement).value
refuse = ''; await open(2); out.firmwareAgain = chosen(); await click(find('Start', card('swarm-4'))); out.savedAgain = take()
builds = []; await open(3); later(); await click(find('Start', card('swarm-4'))); out.firmwareGone = [chosen(), take()]
noList = EMULATOR_SWARM_DISABLED; await poll(instances); out.closedWhenOff = closed
await act(async () => { root.unmount() })
console.log(JSON.stringify(out))
process.exit(0)
