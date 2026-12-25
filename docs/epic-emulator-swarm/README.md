# Epic: emulator swarm

KeepKey Desktop runs up to 32 firmware emulators at once, each isolated, at almost
no cost while they wait. Off by default.

| Phase | State |
|---|---|
| 1. Stop the CPU spin in the firmware | on fork alpha since 2026-12-23 (`60b53035d`); reaches Desktop with the next certified emulator |
| 2. Move today's single emulator into a child process | not started, see below |
| 3. Swarm manager and API | done, branch `feat/emulator-swarm` |
| 4. Grid of live screens | done, same branch |

## Try it

Settings → Feature Flags → turn on **Emulator**, then **Emulator swarm** under it →
**Open emulator swarm**. Choose how many, a recovery phrase and a firmware, press Start.

Every wallet here is disposable: a new random phrase, or a public test phrase. Never
send real money to one. They are kept in `~/.keepkey/emulator/swarm`, apart from your
own emulator wallets.

## Scripts

`POST http://localhost:1646/emulator/swarm/<what>` with a JSON body and a pairing key
(`Authorization: Bearer …`). It works with no KeepKey connected.

| what | body | answer |
|---|---|---|
| `list` | `{}` | `{ instances }`: running ones and saved wallets |
| `start` | `{ id?, seed?, build?, autoApprove? }` | the instance; without `id` the next free name |
| `status` | `{ id, boot }` | the instance: state, prompt, screen |
| `call` | `{ id, boot, method, params }` | one hdwallet call; waits until the device has answered |
| `wire` | `{ id, boot, type, data }` | one raw firmware message, `data` in hex |
| `answer` | `{ id, boot, prompt, approved }` or `pin` or `passphrase` | the instance |
| `auto-approve` | `{ id, boot, on }` | the instance |
| `stop` | `{ id, boot }` | saves the wallet and ends the process |
| `erase` | `{ id }` | deletes a stopped wallet |

- `seed`: `random` (default), `all`, `abandon` or `alcohol`. No request can carry words.
- `build`: the SHA-256 of an installed emulator firmware. Leave it out for the app's own.
- `boot` comes with the instance and says which start of it you mean.
- `call` answers `{ ok, result | error, pages }`. `pages` is every page the device drew,
  with its text and what it was answered. A refusal by the device is an answer, not an error.
- Bytes in an answer are hex. `screen` is 256 × 64, one bit a pixel, base64.

```sh
swarm() { curl -s localhost:1646/emulator/swarm/$1 -H "Authorization: Bearer $KEY" -d "$2"; }
swarm start '{"seed":"all"}'                    # {"id":"swarm-1","boot":1787…,"state":"ready",…}
swarm call  '{"id":"swarm-1","boot":1787…,"method":"ethGetAddress","params":[{"addressNList":[2147483692,2147483708,2147483648,0,0],"showDisplay":true}]}' &
swarm status '{"id":"swarm-1","boot":1787…}'    # …"prompt":{"id":4,"kind":"button","title":"Ethereum Account #0",…}
swarm answer '{"id":"swarm-1","boot":1787…,"prompt":4,"approved":true}'
```

## Rules, and what keeps them

1. **One wallet, one owner.** An exclusive file lock; a second start is refused, also
   from another Desktop (macOS).
2. **Never your own wallets.** Its own folder; names cannot leave it; phrases come from
   Desktop only.
3. **A child never sees the key.** It gets its one decrypted image over a pipe.
4. **No network.** On macOS the system also refuses files, the home folder and other
   programs (`sandbox-exec`). Windows has no such fence: only run firmware you trust.
5. **No "current emulator".** Every request names the instance and its boot number, and
   an answer names the prompt. A late one is refused.
6. **Auto-approve** is per instance and off by default.
7. **Limits.** 32 instances. An emulator that is silent for 2 minutes while working is
   ended alone, and so is one that has only drawn for 40; a page nobody answers for
   4 minutes is declined. Time the Mac sleeps does not count. The wallet is saved after
   every call, and firmware that finds no wallet in a saved one is refused instead of
   getting a new one.

## What it costs

M4 Max, the firmware bundled today, which still spins (2026-12-25):

| | CPU | Memory | Time |
|---|---|---|---|
| 32 idle | 14% of one core | 1.2 GB | |
| 32 waiting on a page | 0.0% (was a whole core each) | 1.3 GB | |
| Start 32 | | | 0.7 s |
| Approve all 32, all signed | | | 0.3 s |

Firmware without phase 1 spins while a page waits. Desktop freezes such an emulator
(`SIGSTOP`) once its screen has been still for 1.5 s and wakes it to answer, so this
works with every firmware build. Phase 1 is needed for today's single emulator, which
runs inside Desktop and cannot be frozen, and on Windows, where nothing is frozen.

`bench.c` measures one library without Desktop:
`cc -O2 bench.c -o bench && ./bench ./libkkemu.dylib confirm 6`

## Tests

- `make test-emu-swarm` on the real library (`KK_EMU_DYLIB` picks another): 16 sign at
  once from 16 seeds; one is killed and 15 finish; pages, PIN, hang, lock, sandbox, HTTP.
- `make test-unit`: the switch, the API and the view.

## Phase 2, and why it waits

Today's emulator runs inside Desktop (`emulator.ts`, `emulator-window.ts`,
`emulator-transport.ts`, about 1,900 lines). If it hangs, the watchdog ends all of
Desktop. Moving it into a child fixes that, but it is the code that opens the
`default` wallet, which can hold real funds, so it needs the owner at hand.

## Known limits

- A wallet wiped inside the swarm has to be erased before its name can start again. So has
  one with twelve or more wrong PINs: its countdown is longer than rule 7 allows.
- The chosen firmware is not kept with a wallet. After a restart of Desktop, a wallet made on
  7.16.0 starts on the bundled 7.17.0 unless 7.16.0 is chosen again, and cannot go back.
- The emulator library has no idle clock, so an emulator never locks itself.
- One child is one process because the library keeps its state in C globals.
- The main wallet view keeps one active device. A dashboard for many devices would
  touch every use of `engine.` and is out of scope.
