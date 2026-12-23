# Epic: emulator swarm

Status: exploration, 2026-12-22. Based on develop `e75959539`, firmware `296aa1e2c`.
Goal: Vault runs many emulators at once, in real time, isolated, at low host cost.

## Why it pegs the CPU

A waiting prompt spins. Confirm, PIN, passphrase and dice all wait in
`tiny_msg_poll_and_buffer()` (firmware `lib/board/messages.c`) with no sleep on
emulator builds. Confirm and PIN also repack the 256x64 screen on every pass.
Idle is already cheap: the poll thread sleeps 16 ms.

Measured on an M4 Max, one process per emulator, blank in-memory flash:

| Case | Before | With `wait-nap.firmware.patch` |
|---|---|---|
| 1 idle | 0.1% of a core | 0.1% |
| 1 waiting on a confirm | 95% | 1.2% |
| 32 waiting on a confirm | not run (would need about 30 cores) | 48% of one core, 80 MB total |
| Ping + confirm round trip | 18.9 ms | 20.0 ms |

- The patch sleeps 1 ms per empty poll, `#ifdef EMULATOR` only.
- The standalone `kkemu` in `~/.keepkey/emulator` (13 Sep) burns 87% of a core
  even when idle. One built from the pinned firmware uses under 1%.
- Only confirm was measured. PIN, passphrase and dice share the wait function.
- Firmware unit and python-keepkey suites have not been run on the patch.

Reproduce: `cc -O2 bench.c -o bench && ./bench ./libkkemu.dylib confirm 6`

## What stops Vault running two

- `libkkemu` keeps all state in C globals; a second `kkemu_init` returns -1.
- `emulator.ts` holds one `ffi`, one `activeFlash`, one `emuInstance`.
- `emulator-window.ts` holds one window, one pending confirm, one frame queue.
- `emulator-transport.ts` always reports the single `emulator-default` device.
- `index.ts` builds one `EngineController`; signing code reads `engine.isEmulator`
  throughout, and REST serves that one engine on port 1646.
- The watchdog kills all of Vault if an emulator call hangs.

## Design: one child process per emulator

Vault is the supervisor. Each child is a Bun process that loads the existing
library, owns one flash image in memory, and talks to Vault over its IPC pipe.
A Bun child measured 9 MB and 0.3% CPU idle.

Rejected:
- Context pointers through the firmware: a rewrite of shared device code.
- Loading copies of the library in one process: it works (tested), but a crash
  takes down Vault and every seed shares one address space.
- Containers: no macOS key store, extra VM, nothing gained over a process.

## Rules

1. One flash image has one owner. Starting it twice is refused (exclusive lock).
2. Swarm wallets are a separate, disposable kind: generated seeds, own folder.
   A swarm can never open `default` or any other saved wallet.
3. A child gets only its own decrypted flash. Vault keeps the key store key.
4. No child opens a network port. The pipe is the only way in.
5. Every request, frame and decision carries the instance id and boot number.
   No "current emulator" fallback: a missing id is an error.
6. Auto-approve is set per instance, off by default, disposable wallets only.
7. Limits: a maximum instance count and a deadline per call. A hung child is
   killed alone, and its last saved flash is kept.

## Phases

1. **Stop the spin.** Land the patch in firmware alpha with a CPU regression
   test, run both suites, then ship a new certified library in Vault.
   Helps today's single emulator.
2. **Move the single emulator into a child.** Same UI and behaviour. The
   watchdog then kills the child instead of Vault.
3. **Swarm manager.** `Map<id, child>`, start/stop/list, rules above, an API
   addressed by instance id. Test: 16 instances signing at once, each signature
   from its own seed; kill one, the other 15 finish.
4. **Swarm view.** A grid of live screens with per-instance approve/reject.

The main wallet UI keeps one active device throughout. Making the whole
dashboard multi-device would touch every `engine.` use and is out of scope.

## Open decision

Who drives the swarm in phase 3: test scripts through the API (assumed here),
or people through the UI? The second pulls phase 4 forward.
