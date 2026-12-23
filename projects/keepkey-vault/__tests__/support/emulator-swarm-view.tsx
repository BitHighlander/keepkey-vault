import { JSDOM } from 'jsdom'
import { mock } from 'bun:test'
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage']) (globalThis as any)[key] = key === 'window' ? dom.window : (dom.window as any)[key]
;(window as any).matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
;(dom.window as any).HTMLCanvasElement.prototype.getContext = () => null
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const base = { build: null, autoApprove: false, confined: true, screen: null, firmware: '7.17.0' }
const page = (id: number, body: string) => ({ id, kind: 'button', title: 'Send', body })
let instances: any[] = [
  { ...base, id: 'swarm-1', boot: 11, state: 'busy', prompt: page(101, '1 BTC to bc1qone') },
  { ...base, id: 'swarm-2', boot: 12, state: 'busy', prompt: page(102, '2 BTC to bc1qtwo') },
  { ...base, id: 'swarm-3', boot: 13, state: 'busy', prompt: { id: 103, kind: 'pin', title: '', body: '' } },
  { ...base, id: 'swarm-4', boot: 0, state: 'stopped', prompt: null },
]
const sent: any[] = []
let refuse = ''
mock.module('../../src/mainview/lib/rpc', () => ({ onRpcMessage: () => () => {}, rpcRequest: async (method: string, params: any) => {
  if (method === 'emulatorListBuilds') return { builds: [{ id: 'f'.repeat(64), version: '7.16.0' }], selected: null, next: { id: null } }
  if (params.what === 'list') return { instances }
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
const root = createRoot(document.body.appendChild(document.createElement('div')))
await act(async () => { root.render(<ChakraProvider value={defaultSystem}><EmulatorSwarm onClose={() => { closed++ }} /></ChakraProvider>) })

const find = (label: string, scope: ParentNode = document) => [...scope.querySelectorAll<HTMLElement>('button,input,select')].find(node => node.getAttribute('aria-label') === label || node.textContent?.trim() === label)!
const card = (id: string) => document.querySelector(`[data-emulator="${id}"]`)!
const click = async (node: HTMLElement) => { await act(async () => { node.click() }) }
const type = async (node: HTMLElement, value: string) => { await act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value)
  node.dispatchEvent(new dom.window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
}) }
const take = () => sent.splice(0)
const poll = async (next: any[]) => { instances = next; await act(async () => { await Bun.sleep(320) }) }
const out: Record<string, any> = {}

out.text = card('swarm-2').textContent
await click(find('Approve on swarm-2')); out.approve = take()
await click(find('Reject on swarm-1')); out.reject = take()

await type(find('PIN: swarm-3'), '1739')
await click(find('Continue', card('swarm-3'))); out.pin = take()
await poll(instances.map(it => it.id === 'swarm-3' ? { ...it, prompt: { id: 104, kind: 'pin', title: '', body: '' } } : it))
out.pinClearedForNextPrompt = (find('PIN: swarm-3') as HTMLInputElement).value

await click(card('swarm-1').querySelector('input[type=checkbox]') as HTMLElement); out.auto = take()

await click(find('Delete', card('swarm-4'))); out.deleteAsksFirst = take()
await click(find('Delete', card('swarm-4'))); out.deleted = take()

await type(find('How many emulators'), '3'); await type(find('Recovery phrase'), 'all'); await type(find('Emulator firmware'), 'f'.repeat(64))
await click(document.querySelector<HTMLElement>('form button[type=submit]')!); out.started = take()
await click(find('Stop all')); out.stopped = take()

refuse = 'swarm-9 is already running.'
await click(find('Start', card('swarm-4'))); out.problem = document.querySelector('[role=alert]')?.textContent; take()
await act(async () => { document.querySelector('[role=dialog]')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) }); out.closed = closed
await act(async () => { root.unmount() })
console.log(JSON.stringify(out))
process.exit(0)
