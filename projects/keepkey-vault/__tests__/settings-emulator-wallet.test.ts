import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url).pathname

test('Settings asks in the page before it erases an emulator wallet, and keeps the reason when that fails', () => {
  const run = Bun.spawnSync([process.execPath, new URL('./support/settings-emulator-wallet.tsx', import.meta.url).pathname], {
    cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 30_000,
  })
  const line = run.stdout.toString().split('\n').find(text => text.startsWith('EMULATOR_WALLET_RESULT '))
  if (!line) throw new Error(run.stderr.toString() || run.stdout.toString())
  // Every button names the wallet, takes Cancel and Escape for no, and sends its request once, without a time limit.
  const asked = (method: string, params: object | null) => ({
    text: 'Delete My savings · savings and its recovery phrase from this computer?', focus: 'Cancel', cancelled: true, escaped: true,
    before: 0, doubleClicked: 0, sent: [[method, params, 0]], questionGone: true,
  })
  expect(JSON.parse(line.slice('EMULATOR_WALLET_RESULT '.length))).toEqual({
    dangerZone: { text: asked('', null).text, sent: [] },
    wipe: asked('wipeDevice', null),
    delete: asked('emulatorDeleteFlash', { name: 'savings', stopIfRunning: true }),
    new: asked('emulatorCreateWallet', { wordCount: 12, replaces: 'savings' }), saidNew: 'savings: New seed loaded.',
    badImport: { question: false, said: 'Expected 12, 18, or 24 words, got 2' },
    import: asked('emulatorImportWallet', { name: 'savings', mnemonic: 'all all all all all all all all all all all all' }),
    saidAfterRestart: 'savings is unchanged. This is not a valid recovery phrase.',
    reopened: { said: 'savings is unchanged. This is not a valid recovery phrase.', question: false },
  })
}, 30_000)

test('no screen relies on confirm(), alert() or prompt(): the Mac shows nothing for them, and confirm() answers no', () => {
  const uses = [...new Bun.Glob('src/mainview/**/*.{ts,tsx}').scanSync(root)]
    .filter(file => /(^|[^\w.])(window\.)?(confirm|alert|prompt)\(["'`\w]/m.test(readFileSync(root + file, 'utf8')))
  expect(uses).toEqual([])
})
