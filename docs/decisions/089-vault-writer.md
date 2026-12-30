# Write into a vault, and go back after a stop

Status: 2026-12-30. Step 5 of the [plugin decision](086-obsidian-plugin.md), for
[#45](https://github.com/DeveloPassion/TypedMark/issues/45). Extends the [safe-writes decision](068-safe-writes.md), the
[planned-state decision](078-the-collection-as-planned.md), and the [planner decision](088-planners-on-files.md).

## Decision

- **`VaultWriter` in `src/vault-write.ts` writes a `Change` all or nothing,** where a file cannot be replaced in one step and the app can end at any moment. The engine exports it. It uses no Node and knows nothing of Obsidian.
- **It asks nine things of the files** (`VaultFiles`): `list`, `read`, `stat`, `create`, `replace`, `move`, `remove`, `removeFolder`, and `makeFolder`. The comments there say what each one must guarantee. Everything that goes in and out is data, so the writer
  can run in the worker, and the page answers with Obsidian.
- **A call that finds a place taken or another text says `false`, and an error means that nobody knows.** `create`, `replace`, and `move` say `false` only when nothing changed. After an error, the writer looks at the files itself.
- **A change becomes numbered steps, each with one file and one change:** a move, a new text, or a new note. The order is folders that change their case, notes that go, moves, texts, and new notes. The target of a move is free then. A circle and another
  case take a free name beside the target, such as `typedmark-move-7.md`.
- **The work folder has a file for each fact.** `7.old` and `7.new` are the texts of step 7. The empty file `7.start` says that it began, and `7.back` that it is as if it never began. An empty file has no half.
- **The result is data.** `written`; `refused` with a reason, when nothing is written or all is back; `changed` with the paths, when all is written and a note has another text now; `interrupted`, when not all files are back.
  After `changed`, `keep` completes the write, and `look` and `recover` go back. Each refusal of a write has the rule `ER-14`.
- **`look` shows a recovery before anything changes:** half-written notes, notes that somebody edited, places that are taken, and files that are gone or have no complete copy. `recover` gets what the person saw. When there is another half-written or edited note by then, or a place is taken,
  it changes nothing and gives the new state.
- **The caller keeps the copy of an edited text.** `recover` gets a function for that, because the folder of the plugin is not in the collection. The old text goes over an edit only when this function has ended.
- **One operation at a time.** The queue is in the `VaultWriter`, so a collection has one of them. The lock has the id of the device. A lock with the own id that an operation finds is an interrupted write, because the queue holds each running one.
- **`update --recover` reads both journals.** `src/folder-recovery.ts` answers the nine calls with `node:fs`, and runs the same recovery. It never copies an edit away: it stops and names the note, as before. `half` in its answer names a note in which the write stopped.
- **The lock names the device.** With the process of a desktop app, a command on that machine sees whether the app still runs. For another device, or a desktop with another host name, the CLI and the MCP server say that another device writes, and do not take the lock.

## How a plugin answers the calls

For a file that the index of Obsidian has, `Vault` answers, and for each other one the adapter.

| Call | In Obsidian | Take care |
| --- | --- | --- |
| `list` | `adapter.list` | Undefined after `adapter.exists` says no. On a desktop, a broken link makes the complete call fail, and links look like folders, so `node:fs` is better there |
| `read` | `readBinary` | Undefined only when `exists` says no. Another error stays an error |
| `stat` | `adapter.stat` | Not `file.stat`, which is the index. It must find another case on a disk that ignores it, as the adapter does |
| `create` | `Vault.create` or `createBinary` | Ask `adapter.exists` first, and answer `false`. Another error stays an error |
| `replace` | `Vault.process` | Compare inside the function, and throw to write nothing. For bytes that are no UTF-8: `readBinary`, compare, `modifyBinary` |
| `move` | `Vault.rename`, never `FileManager.renameFile` | Ask `adapter.exists` for the target first, and answer `false` |
| `remove` | `Vault.delete` or `adapter.remove` | Only files of the work folder |
| `removeFolder` | `adapter.rmdir(path, true)` | Only an empty folder of the work. With `false`, a desktop always fails, and one empty hidden folder stays |
| `makeFolder` | `adapter.mkdir` | It makes the ones above too |

Each path goes from the collection, so a collection in a folder of the vault needs that folder in front. The plugin gives the writer an id that stays on the device, from its local storage.

## What differs from 086

- **To create a folder is no step.** Nothing goes back from it, because folders stay. It comes directly before the step that needs it.
- **A note that goes moves into the work folder,** as in 068, and is compared there. 086 did not say how it goes. A new note that a recovery takes back goes there too. So a text that somebody saves at the last moment is never deleted.
- **"I gave up" is an empty file `done` beside the name in the lock.** To write into the name can leave a half of it. On a phone, nobody could say then whose lock it is.
- **Only a text gets a mark before it goes back.** A move is in one of two places, and the bytes of a text can be a half. Each step gets the mark after it.
- **Another case takes two steps on each platform.** The code of Obsidian 1.16.2 for a phone takes the file itself for a taken target, always and not only on Android.
- **The lock has the id of the device, and not the one of the run.** The queue answers the question about this run. Two vaults on one machine have two ids, so none takes the running write of the other one for its own.
- **The folder beside the lock has one name for each device,** `.typedmark-update-<id>`. When a stop or a desktop leaves it, the next write uses it again.
- **A recovery of the command keeps the name of the command in the lock** when it stops before an edit. So the app names the command from there on, and does not go on by itself.

## Cost

Calls for a collection of 500 notes in 20 folders, with 10 types:

| Files of the plan | Texts | Moves with a text | Recovery of these from the last step |
| --- | --- | --- | --- |
| 1 | 559 | 563 | 30 and 36 |
| 10 | 631 | 671 | 138 and 189 |
| 200 | 2,151 | 2,771 | 2,238 and 3,059 |

The comparison takes 540 of them: one for each note and each folder. With `seen`, most of these ask for the time and the size, and do not read. A text takes eight calls, a move three more, and a new note six.
Nobody measured the time on a phone.

## Limits

- What 086 says about a phone is from the code of Obsidian. The tests have a model of it, and no phone.
- A recovery sees a folder that changes its case as one thing. It does not name what a person took out of it.
- A person can make an empty file at the place of a new note, after a stop at exactly this step. It counts as half-written, so the recovery shows it and takes it away.
- When the local storage of a phone is lost, its id is another one, and its own interrupted write is one of another device. Then only a command can go back, after the person removed `writer` from the work folder. The folder must be complete there, also with its empty files.
- A second `VaultWriter` for one collection, such as after a new start of the plugin during a write, does not know the queue of the first one. The window that stays in front prevents that.
- Obsidian on a desktop gives up a call after one minute, and the disk can still do it later. The writer goes back then, and does not see what comes after.
- After a recovery, a file whose name was in NFD has it in NFC, because Obsidian writes each name so. No link depends on that.
- A release before this one stops at the new journal with an error, and puts its own name into the lock. Then the command of a newer release has to recover.
- The marks and the copies are not flushed to the disk, as in 068. After a power loss, a mark can be missing, and then a step that was done stays as it is.
- The preview of the plugin has to name the folders that get empty. The writer does not say it.

## Verification

- `tests/vault-write.test.ts` has a model of a vault: names in NFC with normal spaces, a disk with and without case, a `rename` that refuses, texts that stop at a byte, and the `rmdir` of a phone and of a desktop. One change has each kind of step. The app stops at each call and in each text.
  The recovery stops at each call too, two times one after the other. The files are the old ones or the new ones each time. Each call also fails once, before and after it did its work.
- Between a stop and the recovery, a person edits, shortens, moves, deletes, or makes each file. Another program saves at each call of a write, and at random calls of a recovery. No text is lost, and what is not back is named.
- `tests/vault-random.test.ts` does the same with random files, changes, and stops.
- `tests/folder-recovery.test.ts` stops the writer at each call on a real disk, and the command recovers. An app leaves the write of a command alone, and a command the one of a phone.
- `tests/planners-on-files.test.ts` writes each plan into a vault and into a folder, and compares the files.
- 22 parts of the writer were taken out, one at a time, such as a mark, a comparison, and the last look. A test failed for 21 of them. The last one is a second guard for two recoveries at one moment, and the first guard is enough.

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md),
[Obsidian API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts).
