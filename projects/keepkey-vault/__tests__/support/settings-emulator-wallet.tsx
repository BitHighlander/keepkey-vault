/** Driver for settings-emulator-wallet.test.ts: the real Settings drawer with an emulator running. Prints what
 * each button that erases a wallet asked and sent. In its own process, so its DOM stays out of other suites. */
import { mock } from 'bun:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
const g = globalThis as any
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'localStorage']) {
  g[key] = key === 'window' ? dom.window : (dom.window as any)[key]
}
g.window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
g.window.confirm = g.confirm = () => { throw new Error('On the Mac this shows nothing') }
g.IS_REACT_ACT_ENVIRONMENT = true

const ERASES = ['wipeDevice', 'emulatorDeleteFlash', 'emulatorCreateWallet', 'emulatorImportWallet']
let sent: unknown[] = []
/** What the next of them does. */
let answer: () => Promise<unknown> = async () => ({})
mock.module('../../src/mainview/lib/rpc', () => ({
  rpcRequest: async (method: string, params: unknown, limit: number) => {
    if (ERASES.includes(method)) { sent.push([method, params, limit]); return answer() }
    return method === 'emulatorListBuilds' ? { builds: [], selected: null } : method === 'emulatorListWallets' ? [{ name: 'other', isActive: false }, { name: 'savings', label: 'My savings', isActive: true }]
      : method === 'getAppSettings' ? { pioneerServers: [], disabledNetworks: [], evmSimulationRpcUrls: {} } : {}
  },
  onRpcMessage: () => () => {},
}))

const React = await import('react')
const { act } = React
const { createRoot } = await import('react-dom/client')
const { ChakraProvider, defaultSystem } = await import('@chakra-ui/react')
await import('../../src/mainview/i18n/index')
const { DeviceSettingsDrawer } = await import('../../src/mainview/components/DeviceSettingsDrawer')
const { EmulatorNotice } = await import('../../src/mainview/components/EmulatorNotice')
const container = document.createElement('div')
document.body.appendChild(container)

let restart = () => {}, setOpen = (_: boolean) => {}
/** App.tsx: it keeps the message, and mounts the drawer anew when the emulator goes and comes back. */
function Host() {
  const [open, set] = React.useState(true)
  const [boot, setBoot] = React.useState(0)
  const [message, setMessage] = React.useState<string | null>(null)
  restart = () => setBoot(boot => boot + 1)
  setOpen = set
  return <>
    <DeviceSettingsDrawer key={boot} open={open} onClose={() => set(false)} deviceState={{ state: 'ready', isEmulator: true } as any} onEmulatorMessage={setMessage} />
    <EmulatorNotice message={message} onMessage={setMessage} />
  </>
}
await act(async () => { createRoot(container).render(<ChakraProvider value={defaultSystem}><Host /></ChakraProvider>) })

const settle = () => act(async () => { await Bun.sleep(10) })
const question = () => container.querySelector('[role="alertdialog"]')
const button = (label: string, within: ParentNode = container) => [...within.querySelectorAll('button')].find(button => button.textContent === label)!
const click = async (label: string, within?: ParentNode) => { act(() => button(label, within).click()); await settle() }
const drawerOpen = () => container.querySelector('[aria-label="Settings"]')?.getAttribute('aria-hidden') === 'false'
const said = () => container.querySelector('[role="alert"] p')?.textContent ?? null
const type = (text: string) => act(async () => {
  const box = container.querySelector('textarea')!
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text)
  box.dispatchEvent(new Event('input', { bubbles: true }))
})
/** Asks, is told no twice, then yes. */
async function press(label: string) {
  sent = []
  await click(label)
  const asked = { text: question()?.querySelector('p')?.textContent, focus: document.activeElement?.textContent }
  await click('Cancel', question()!)
  const cancelled = !question()
  await click(label)
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  const escaped = !question() && drawerOpen()
  const before = sent.length
  await click(label)
  // The page may have scrolled the answer under the pointer of a double-click.
  await act(async () => { button(label, question()!).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })) })
  const doubleClicked = sent.length
  await click(label, question()!)
  return { ...asked, cancelled, escaped, before, doubleClicked, sent, questionGone: !question() }
}

const results: Record<string, unknown> = {}
await click('Advanced')
await click('Wipe Device')
results.dangerZone = { text: question()?.querySelector('p')?.textContent, sent }
await click('Cancel', question()!)
results.wipe = await press('Wipe Emulator')
results.delete = await press('Delete Flash')
await click('+ Seed tools (generate / import / reveal)')
results.new = await press('New Seed')
results.saidNew = said()
await type('one two')
await click('Import Seed')
results.badImport = { question: !!question(), said: said() }
await type(' all all all all all all all all all all all all ')
// It fails: the old wallet starts again, and the drawer with it.
answer = async () => { restart(); await Bun.sleep(5); throw new Error('This is not a valid recovery phrase.') }
results.import = await press('Import Seed')
await settle()
results.saidAfterRestart = said()
await click('Device')
await click('Wipe Emulator')
await act(async () => setOpen(false))
await act(async () => setOpen(true))
await settle()
results.reopened = { said: said(), question: !!question() }
console.log('EMULATOR_WALLET_RESULT ' + JSON.stringify(results))
process.exit(0)
