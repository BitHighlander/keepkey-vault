# Epic: emulator swarm

KeepKey Desktop runs up to 32 firmware emulators at once, each isolated, at almost
no cost while they wait. Off by default.

| Phase | State |
|---|---|
| 1. Stop the CPU spin in the firmware | done, bundled since certified alpha `8a18e31ac` (2026-12-26) |
| 2. The main window's emulator in a process of its own | done, branch `feat/emulator-own-process`; not yet run on Windows or on a wallet that holds money |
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
4. **No network and no USB.** On macOS the system also refuses files, the home folder and
   other programs (`sandbox-exec`). Windows has no such fence: only run firmware you trust.
5. **No "current emulator".** Every request names the instance and its boot number, and
   an answer names the prompt. A late one is refused.
6. **Auto-approve** is per instance and off by default.
7. **Limits.** 32 instances. An emulator that is silent for 2 minutes while working is
   ended alone, and so is one that has only drawn for 40; a page nobody answers for
   4 minutes is declined. Time the Mac sleeps does not count. The wallet is saved after
   every call, and firmware that finds no wallet in a saved one is refused instead of
   getting a new one.

## What it costs

M4 Max. The swarm rows were measured with firmware that still spins (2026-12-25):

| | CPU | Memory | Time |
|---|---|---|---|
| 32 idle | 14% of one core | 1.2 GB | |
| 32 waiting on a page | 0.0% (was a whole core each) | 1.3 GB | |
| Start 32 | | | 0.7 s |
| Approve all 32, all signed | | | 0.3 s |
| One waiting on a page, never frozen | 3% of a core (was 104%) | 2.5 MB more | |

Firmware without phase 1 spins while a page waits. Desktop freezes such an emulator
(`SIGSTOP`) once its screen has been still for 1.5 s and wakes it to answer, so this
works with every firmware build. The main window's emulator is never frozen, and on Windows
nothing is: there the bundled firmware's own waiting (phase 1) keeps the core free.

`bench.c` measures one library without Desktop:
`cc -O2 bench.c -o bench && ./bench ./libkkemu.dylib confirm 6`

## Tests

- `make test-emu-swarm` on the real library (`KK_EMU_DYLIB` picks another): 16 sign at
  once from 16 seeds; one is killed and 15 finish; pages, PIN, hang, lock, sandbox, HTTP.
- `make test-emu-process`: the main window's emulator on the real library, in a home folder
  of its own: saves, crash, hang, delete, disk that refuses, one that talks nonsense; and
  with the real engine, every way a start or an import can go wrong with a wallet, among them
  a stop and a crash every 75 ms of an import. GitHub's Windows build runs the first part, the
  process alone, on the app it has built.
- `make test-emu-pin KK_EMU_DYLIB=…`: its PIN prompt, with the real engine.
- `make test-unit`: the switch, the API and the view.

## Phase 2: the main window's emulator

It used to run inside Desktop, where a watchdog had to end all of Desktop when it hung. Now
`emulator.ts` starts the same child program as the swarm (`emulator-process.ts`,
`emulator-child.ts`), behind the same fence on macOS, and no library is ever loaded into
Desktop. What that changes:

- One that crashes or talks nonsense ends alone, and the wallet is as it was last saved. One
  that hangs is ended when it is told to stop, after 3 seconds.
- A notice over every screen says why it ended, or why a change to its wallet failed: the
  screen that asked is often gone by then.
- The wallet is saved four times a second while anything is said, also while a page waits,
  not only after a confirmed call and at the end. A save writes a new file and then puts it
  in place. The key is read once, so a Keychain that locks later keeps nothing from being saved.
- Changes that cannot be written (a full disk, a virus scanner that has the file open) are
  kept in memory and tried again until it works. If the emulator is stopped before that, it is
  said, and no other wallet starts until they are written.
- Starting and stopping take turns and are awaited (`initEmulator`, `stopEmulator`). A start
  never says "running" for another wallet than the one it was asked for, and a stop ends one
  that is still starting.
- A new seed, an import and a change of firmware work on a copy, `<name>.enc.next`. The
  wallet's own files change in one step at the end, once the new words are acknowledged or
  the other firmware runs; only then is that firmware the chosen one. Whatever comes in
  between, a quit, a crash, a power cut or a full disk, leaves the wallet as it was. One
  wallet at a time: a second try is refused.
- Firmware that puts a wallet into a newer format as it opens it, such as the one an update of
  Desktop brings, gets a copy too. An ordinary start changes nothing, and makes none.
- A stop, a switch or a delete that comes in between ends it first, and nothing undoes it later.
- Once an emulator has ended, Desktop connects to a KeepKey that is plugged in. Only Windows did.
- As fast as before: 23 ms for an address, 29 ms for a signature.

It also ends faults that 1.7.9 still has. Each of them could cost a wallet:

| Before | Now |
|---|---|
| Importing over a wallet with a saved phrase loaded the old phrase again, failed, and deleted both | It works, and the new phrase is saved before anything is loaded |
| A mistyped phrase was refused after the old wallet had been wiped | It is checked before anything is touched |
| Any failure while a seed was made or imported deleted the wallet's files | They were never touched, and the wallet runs again |
| A quit or crash while new words were on the screen left only the new, unconfirmed wallet | The old wallet is there at the next start |
| Newer firmware rewrote a wallet that it then failed to run; the older one could not read it any more | It gets a copy until it runs and can use the wallet's keys |
| Firmware that was only being tried stayed the chosen one after a quit or a crash | It is chosen once it runs the wallet |
| "Wipe Emulator" in Settings, right beside "Stop Emulator", erased the wallet with one click | It asks first, and names the wallet. So does "Wipe Device" further down. A double-click is no yes |
| "New Seed", "Import Seed" and "Delete Flash" did nothing on the Mac: the web view shows no `confirm()` and answers no | They ask in the page |
| A wiped wallet with a saved phrase came back by itself, without its PIN | A wipe or delete takes every saved phrase and copy with it |
| Unplugging a KeepKey disconnected a running emulator | It stays connected |
| A KeepKey that was plugged in, or answered late, took the place of an emulator that was starting. It could be sent the emulator's recovery phrase, and an import that failed could delete its history and contacts from Desktop | The emulator stays, and nothing meant for it reaches a KeepKey, which has its turn afterwards |
| A delete that could not remove the saved phrase took the wallet off the list all the same | It stays in the list until everything else is gone |
| Firmware too old for a wallet offered to set it up again, replaced it by one without PIN, or blanked its file | It is refused, and nothing is changed (one exception below) |
| A stop or switch while a wallet was being checked could delete a healthy one | No file is touched for an emulator that has ended |
| Two Desktops could run one wallet, and the last to quit won | The second is refused (macOS) |
| "New seed" in Settings could wipe a real KeepKey plugged in at that moment | It only ever acts on the running emulator, and only on the wallet that the question named |
| The setup wizard put a new seed on a wallet that already held one | It is refused, as a KeepKey would |

## Known limits

- A quit from the Dock, a logout or the red button leaves no time to ask for the last image.
  What was done in the last quarter of a second is lost then, unless it was a confirmed call.
  ⌘Q and an update wait for it.
- An imported firmware library must be self-contained. On macOS it may link only system
  libraries: the fence hides everything else in the home folders and on other disks.
- The fence has only run on macOS 26 on Apple silicon. One rule name an older macOS does not
  know would refuse the whole fence, and then no emulator starts: try the oldest supported
  macOS and an Intel Mac before a release.
- Windows has no fence, and no lock between two Desktops. The tests with wallet files have
  only run on macOS.
- The fence does not hide which programs run on the Mac, nor how they were started.
- If firmware blanks a wallet it cannot read and its phrase is saved, the wallet is made again
  from the phrase, without its PIN. The old file stays beside it as `<name>.enc.replaced` until
  a wipe or a delete. A new seed leaves it there: it may be the only copy of another one.
- A wallet with a PIN counts as running once its PIN is asked for. If newer firmware fails after
  that, the wallet is in its format already.
- 1.7.9 takes no lock. It and this version can still run one wallet at the same time.
- The copy of a change that failed stays beside the wallet, encrypted like it, until the next
  change, a wipe or a delete: someone may have written its words down already.
- A wallet wiped inside the swarm has to be erased before its name can start again. So has
  one with twelve or more wrong PINs: its countdown is longer than rule 7 allows.
- The swarm does not keep the chosen firmware with a wallet, and makes no copy. After a restart
  of Desktop, a wallet made on 7.16.0 starts there on the bundled 7.17.0 unless 7.16.0 is chosen
  again, and cannot go back.
- The emulator library has no idle clock, so an emulator never locks itself.
- One child is one process because the library keeps its state in C globals.
- The main wallet view keeps one active device. A dashboard for many devices would
  touch every use of `engine.` and is out of scope.
