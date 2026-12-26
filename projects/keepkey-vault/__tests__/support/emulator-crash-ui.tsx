/** Driver for emulator-crash-ui.test.ts: the real start screen and notice after an emulator ended. Prints what
 * is shown. In its own process, so its DOM stays out of other suites. */
import { mock } from 'bun:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
const g = globalThis as any
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'MouseEvent', 'getComputedStyle', 'localStorage']) {
  g[key] = key === 'window' ? dom.window : (dom.window as any)[key]
}
g.window.matchMedia ??= () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
g.IS_REACT_ACT_ENVIRONMENT = true

const listeners = new Set<(status: unknown) => void>()
let status: any
let devices = Promise.resolve([])
mock.module('../../src/mainview/lib/rpc', () => ({
  rpcRequest: async (method: string) => method === 'emulatorStatus' ? status : method === 'getRegisteredDevices' ? devices
    : method === 'emulatorListWallets' ? [{ name: 'savings', hasMnemonic: false, isActive: true, isSelected: true, totalUsd: 0 }] : method === 'getAppSettings' ? {} : [],
  onRpcMessage: (name: string, listener: (status: unknown) => void) => { if (name === 'emulator-status') listeners.add(listener); return () => listeners.delete(listener) },
  rpcFire() {},
}))
mock.module('../../src/mainview/hooks/useVaultPortfolios', () => ({ useVaultPortfolios: () => ({ portfolios: [], loading: false, error: null, reload: async () => {}, setIncluded: async () => {} }) }))

const { act, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { ChakraProvider, defaultSystem } = await import('@chakra-ui/react')
await import('../../src/mainview/i18n/index')
const { PreReadyScreen } = await import('../../src/mainview/components/PreReadyScreen')
const { EmulatorNotice } = await import('../../src/mainview/components/EmulatorNotice')
const nothing = () => {}
const props = { view: 'no-device', phase: 'splash', unlocking: false, bitcoinOnly: false, emulatorEnabled: true, showUnlockButton: false, unlockError: null,
  device: { state: 'disconnected', updatePhase: 'idle' }, onUnlock: nothing, onRetry: nothing, onInstall: nothing, onOpenVault: nothing, onViewPortfolio: nothing } as any
/** App.tsx */
function Host() {
  const [message, setMessage] = useState<string | null>(null)
  return <><PreReadyScreen {...props} /><EmulatorNotice message={message} onMessage={setMessage} /></>
}
const settle = () => act(async () => { await Bun.sleep(30) })

async function look(first: any, meanwhile?: () => void) {
  status = first
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(<ChakraProvider value={defaultSystem}><Host /></ChakraProvider>) })
  meanwhile?.()
  await settle()
  const notice = container.querySelector('[role="alert"]')
  const result = { said: notice?.querySelector('p')?.textContent, stopButton: container.textContent!.includes('Stop emulator'), closes: false }
  await act(async () => { notice?.querySelector('button')!.click() })
  result.closes = !container.querySelector('[role="alert"]')
  listeners.clear()
  container.remove()
  return result
}
const stopped = { state: 'stopped', bridgeReady: false }, running = { state: 'running', bridgeReady: true }
const crashed = { state: 'error', bridgeReady: false, error: 'The emulator stopped working. It closed by itself (SIGKILL).' }
const push = (next: unknown) => () => { for (const listener of listeners) listener(next) }
const results = { nothingRan: await look(stopped), runs: await look(running), crashes: await look(running, push(crashed)) }
let answer!: (devices: never[]) => void
devices = new Promise(resolve => { answer = resolve })
console.log('EMULATOR_CRASH_RESULT ' + JSON.stringify({ ...results, stopAnnouncedFirst: await look(running, () => { push(stopped)(); answer([]) }) }))
process.exit(0)
