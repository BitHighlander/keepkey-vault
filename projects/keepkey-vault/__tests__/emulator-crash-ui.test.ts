import { expect, test } from 'bun:test'

test('a notice says why the emulator ended until it is closed, and the start screen believes the newest status', () => {
  const run = Bun.spawnSync([process.execPath, new URL('./support/emulator-crash-ui.tsx', import.meta.url).pathname], {
    cwd: new URL('../', import.meta.url).pathname, stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
  })
  const line = run.stdout.toString().split('\n').find(text => text.startsWith('EMULATOR_CRASH_RESULT '))
  if (!line) throw new Error(run.stderr.toString() || run.stdout.toString())
  expect(JSON.parse(line.slice('EMULATOR_CRASH_RESULT '.length))).toEqual({
    nothingRan: { stopButton: false, closes: true },
    runs: { stopButton: true, closes: true },
    crashes: { said: 'The emulator stopped working. It closed by itself (SIGKILL).', stopButton: false, closes: true },
    stopAnnouncedFirst: { stopButton: false, closes: true },
  })
}, 30_000)
