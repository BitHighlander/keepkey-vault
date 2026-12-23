import { expect, test } from 'bun:test'

test('each answer goes to the one emulator, start and page it was given for', () => {
  const run = Bun.spawnSync([process.execPath, new URL('./support/emulator-swarm-view.tsx', import.meta.url).pathname], { cwd: new URL('../', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe' })
  if (run.exitCode) throw new Error(run.stderr.toString())
  const out = JSON.parse(run.stdout.toString().trim().split('\n').at(-1)!)
  expect(out.text).toContain('2 BTC to bc1qtwo')
  expect(out.approve).toEqual([{ what: 'answer', body: { id: 'swarm-2', boot: 12, prompt: 102, approved: true } }])
  expect(out.reject).toEqual([{ what: 'answer', body: { id: 'swarm-1', boot: 11, prompt: 101, approved: false } }])
  expect(out.pin).toEqual([{ what: 'answer', body: { id: 'swarm-3', boot: 13, prompt: 103, pin: '1739' } }])
  expect(out.pinClearedForNextPrompt).toBe('')
  expect(out.auto).toEqual([{ what: 'auto-approve', body: { id: 'swarm-1', boot: 11, on: true } }])
  expect(out.deleteAsksFirst).toEqual([])
  expect(out.deleted).toEqual([{ what: 'erase', body: { id: 'swarm-4' } }])
  expect(out.started).toEqual(Array(3).fill({ what: 'start', body: { seed: 'all', build: 'f'.repeat(64) } }))
  expect(out.stopped).toEqual([[1, 11], [2, 12], [3, 13]].map(([n, boot]) => ({ what: 'stop', body: { id: `swarm-${n}`, boot } })))
  expect(out.problem).toBe('swarm-9 is already running.')
  expect(out.closed).toBe(1)
})
