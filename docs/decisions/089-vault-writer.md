# Write into a vault, and go back after a stop

Status: 2026-12-30. Step 5 of the [plugin decision](086-obsidian-plugin.md), for
[#45](https://github.com/DeveloPassion/TypedMark/issues/45). Extends the [safe-writes decision](068-safe-writes.md), the
[planned-state decision](078-the-collection-as-planned.md), and the [planner decision](088-planners-on-files.md).

## Decision

- **`VaultWriter` in `src/vault-write.ts` writes a `Change` all or nothing,** where a file cannot be replaced in one step and the app can end at any moment. The engine exports it. It uses no Node and knows nothing of Obsidian.
- **It asks nine things of the files** (`VaultFiles`): `list`, `read`, `stat`, `create`, `replace`, `move`, `remove`, `removeFolder`, and `makeFolder`. The comments there say what each one must guarantee. Everything that goes in and out is data, so the writer
  can run in the worker, and the page answers with Obsidian.
- **A call that finds a place taken or another text says `false`, and an error means that nobody knows.** `create`, `replace`, and `move` say `false` only when nothing changed. After an error, the writer looks at the files itself.
- **Calls run at the same time only where nothing can change** (2026-12-30): the comparison before the first step, the texts for the work folder, and the last look, eight at a time. The mark, the look at the lock, and the change of each step stay alone and in order.
  After an error, no new call starts, and the way back waits for the ones that run.
- **The caller hears how far it is.** `progress` in the options gets the steps that are done and all of them, first with none done, in a write and in a recovery. An error in it, or a promise that ends with one, changes nothing. The way back of a write that failed says nothing, and `look` neither.
- **A change becomes numbered steps, each with one file and one change:** a move, a new text, or a new note. The order is folders that change their case, notes that go, moves, texts, and new notes. The target of a move is free then. A circle and another
  case take a free name beside the target, such as `typedmark-move-7.md`.
- **The work folder has a file for each fact.** `7.<token>.old` and `7.<token>.new` are the texts of step 7. The empty file `7.<token>.start` says that it began, and `7.<token>.back` that it is as if it never began. An empty file has no half.
- **Each write has a token,** 12 characters that are in the journal and in the name of each file of a step. A file of another token is never read as an own one, and never deleted.
- **The name of the journal says how far the write is.** `journal.tmp` is the first file: nothing has changed. A rename to `journal.json` starts the change, a rename to `complete` ends it, and a rename to `undone` ends the way back. An empty file `undoing` comes before the first file goes back, so a rename to `complete` that ends late does not count.
- **A folder that does not say how far it is stays as it is.** That is one with files of a step and no journal, one with the files or the journals of two writes, or one that has no entry for a text of a step. The writer makes all texts before the first step, so a sync tool has not brought the rest yet. A copy that a power loss cut has an entry, and the recovery goes on without it. The writer and the command refuse such a folder with a reason. A person waits for the rest, or puts the old texts back and removes it.
- **Nothing deletes an only copy.** To give the lock back, the writer deletes only the texts and marks of its own token, and a removed note only when the write is complete. When a removed note comes into the folder after the way back, the lock stays, and the next recovery puts the note back.
- **The writer reads the lock again directly before each step,** and before it completes, goes back, or gives the lock back. With another name there, it stops at once, without a way back, and says so, because another recovery has the files now. When nobody can read the lock, it tries for one second, because to stop there would leave the change half done.
- **The result is data.** `written`; `refused` with a reason, when nothing is written or all is back; `changed` with the paths, when all is written and a note has another text now; `interrupted`, when not all files are back.
  After `changed`, `keep` completes the write, and `look` and `recover` go back. An empty file `waits` says it to the next start of the plugin: `look` has `waits` then, and `keep` works too. Each refusal of a write has the rule `ER-14`.
- **Only a person answers a question, and only when there is one.** An own lock ends without a question, at the next `write` or `look`, when no step began, when a step began and did nothing, when all files are back, and when the write was complete. So `look` can remove a folder of the work, and never changes a file of the collection.
- **`look` shows a recovery before anything changes:** half-written notes, notes that somebody edited, places that are taken, and files that are gone or have no complete copy. `recover` gets what the person saw. When there is another half-written or edited note by then, or a place is taken,
  it changes nothing and gives the new state. `written` says that the write was complete, so the new files stay. When the lock cannot go, the answer is `refused` with the recovery in it, and the next try ends it. All files are back then, or with `complete` the new ones stay. Each answer after a copy names the copies.
- **The caller keeps the copy of an edited text.** `recover` gets a function for that, because the folder of the plugin is not in the collection. Each copy is complete before the first file changes.
- **One operation at a time.** The queue is in the `VaultWriter`, so a collection has one of them. The lock has the id of the device. A lock with the own id that an operation finds is an interrupted write, because the queue holds each running one.
- **A folder that names no writer needs a yes.** `look` gives `unnamed` then, and `recover` gets `agreed` when the person knows of no other device that writes. An empty folder is no lock, and the next write moves it away.
- **A journal can come from a sync tool, so its paths are looked at first.** A path that goes out of the collection, into the work folder, or below a link, or that Windows reads as something else, stops the recovery before anything changes. The recovery of a write of the command looks at them too. A name such as `aux.md` stops it only as a new place: Windows 11 keeps such a file, so an old one can go back.
- **The way back goes from the last step to the first,** so a step is back when it or any step before it has the mark. One lost mark puts no note back twice.
- **When a file goes away between two calls of a look,** another window writes or recovers at this moment. The writer looks once more, and then says to try again. It never tells a person to put texts back by hand for that.
- **The disk decides which names are one.** The writer takes the name that a folder lists, and asks `stat` for another case. A comparison without case is only a careful guess, for the order of the moves and for free names. For a name with an accent, it takes the form that the folder has, and a new name is in NFC, as Obsidian writes it.
- **`update --recover` reads both journals.** `src/folder-recovery.ts` answers the nine calls with `node:fs`, and runs the same recovery. It never copies an edit away: it stops and names the note, as before. `half` in its answer names a note in which the write stopped, and `complete` says that the write was complete and that nothing went back.
- **The lock names the device.** With the process of a desktop app, a command on that machine sees whether the app still runs. For another device, or a desktop with another host name, the CLI and the MCP server say that another device writes, and do not take the lock.

## How a plugin answers the calls

For a file that the index of Obsidian has, `Vault` answers, and for each other one the adapter. The answers were tried in Obsidian 1.16.2 on Windows, with a write that was stopped, a window that was loaded again, and an app that was closed.

| Call | In Obsidian | Take care |
| --- | --- | --- |
| `list` | `node:fs` | Undefined only when `adapter.stat` finds nothing. With `adapter.list`, a broken link makes the complete call fail, and links look like folders |
| `read` | `readBinary` | Undefined only when `adapter.stat` finds nothing. Another error stays an error |
| `stat` | `adapter.stat` | Not `file.stat`, which is the index. It must find another case on a disk that ignores it, as the adapter does |
| `create` | `Vault.create` or `createBinary` | Ask `adapter.stat` first, and answer `false`. No second try, because the first one can leave a half. A hidden file: `adapter.write` or `writeBinary` |
| `replace` | `Vault.process` | Save the open editors first, as below. Compare inside the function, and throw to write nothing. Answer `false` too when the file is gone. When the old or the new bytes are no UTF-8: `readBinary`, compare, `modifyBinary` |
| `move` | `Vault.rename`, never `FileManager.renameFile` | Save the open editors of the file first. Ask `adapter.stat` for the target, and answer `false` |
| `remove` | `Vault.delete` or `adapter.remove` | Only files of the work folder |
| `removeFolder` | `adapter.rmdir(path, true)` | Only an empty folder of the work. With `false`, a desktop always fails, and one empty hidden folder stays |
| `makeFolder` | `adapter.mkdir` | It makes the ones above too |

- **`adapter.exists` says no for each error,** so it is no answer to "is it there". `adapter.stat` gives the error.
- **Save an open editor only when it has something new,** directly before `replace` and `move`: it is `dirty` or `saving`, or its text is another one when all line ends are made equal. Without that, what a person typed in the last two seconds is lost, and the write still says `written`. A save of an
  editor without an edit writes LF into a note with CRLF.
- **Try again for less than one second** after `EPERM`, `EBUSY`, and `EACCES`, except in `create`. Another program, such as a virus scanner, has the file then. The comparison of `replace` and `move` is inside each try.
- **Decode with `fatal` and `ignoreBOM`,** or the mark at the start of a file is lost.

- **Give the adapter a `close()` for the end of the plugin.** After it, no call of that plugin starts, and each call of the next one waits for a late call that still runs. With that, a second writer mixes nothing in Obsidian: tried with 31 new starts and 8 closed windows.

Each path goes from the collection, so a collection in a folder of the vault needs that folder in front. The plugin gives the writer an id that stays on the device, from its local storage.

## What differs from 086

- **To create a folder is no step.** Nothing goes back from it, because folders stay. It comes directly before the step that needs it.
- **A note that goes moves into the work folder,** as in 068, and is compared there. 086 did not say how it goes. A new note that a recovery takes back goes there too. So a text that somebody saves at the last moment is never deleted.
- **"I gave up" is an empty file `done` beside the name in the lock.** To write into the name can leave a half of it. On a phone, nobody could say then whose lock it is.
- **Only a text gets a mark before it goes back.** A move is in one of two places, and the bytes of a text can be a half. Each step gets the mark after it.
- **Another case takes two steps on each platform.** The code of Obsidian 1.16.2 for a phone takes the file itself for a taken target, always and not only on Android.
- **The lock has the id of the device, and not the one of the run.** The queue answers the question about this run. Two vaults on one machine have two ids, so none takes the running write of the other one for its own.
- **The folder beside the lock has one name for each device,** `.typedmark-update-<id>`. When a stop or a desktop leaves it, the next write cleans it and uses it again. With a file in it that nobody may delete, the next one gets a token at the end.
- **The files go before the folder gets another name.** After a window was loaded again in the middle of a write, Windows can keep a file in the folder open, and then the folder cannot be renamed. The file itself can go. The journal goes only when nothing else keeps the folder, and it comes back when the folder still cannot be renamed.
- **The command looks at the way back before it takes the lock.** When it stops before an edit, the name of the app stays in the lock, so the app can go back too.

## Cost

Calls for a collection of 500 notes in 20 folders, with 10 types:

| Files of the plan | Texts | Moves with a text | Recovery of these from the last step |
| --- | --- | --- | --- |
| 1 | 571 | 576 | 40 and 48 |
| 10 | 652 | 702 | 157 and 237 |
| 200 | 2,362 | 3,182 | 2,447 and 3,867 |

The comparison takes 543 of them: one for each note and each folder. With `seen`, most of these ask for the time and the size, and do not read. A text takes nine calls, a move four more, and a new note seven. One of them is the look at the lock.

The calls for one note with a new text, with its comparison:

| When | Calls | At the same time |
| --- | --- | --- |
| Comparison | `read` of the note | yes |
| Before the first step | `create` of the old text and of the new one | yes |
| Its step | `create` of the mark, `read` of the lock, `replace` | no |
| Last look | `read` of the note | yes |
| To give the lock back | `remove` of the old text, of the new one, and of the mark | no |

The three of a step stay alone. The mark has to be there before the change, and the look at the lock directly before it. The three `remove` stay alone too. With eight at a time, a look of another window
came between them two times and said that the folder changes at this moment, and a test forbids that.

On a disk of Windows with `fs/promises`, a new text for 503 notes took 2.0 s and not 2.6 s, the middle of nine runs each. The time before the first step went from 1.1 s to 0.6 s. Obsidian adds its own time to each call, and nobody measured there yet.

## Limits

- **Tried with a real Obsidian only on Windows.** On macOS and Linux, only the tests with a model and with a disk say how it goes.
- **A phone only reads,** as [086](086-obsidian-plugin.md) says now. What the writer has for a phone stays: the lock names a device, a change of case takes a free name, and nothing depends on `rmdir`. The tests have a model of it from the code of Obsidian, and no phone.
- A recovery sees a folder that changes its case as one thing. It does not name what a person took out of it.
- After a stop, a person can make an empty file at the place of the next new note, or make the text of the next note shorter, so that it is the start of the new one. It counts as half-written, so the recovery shows it, and takes it away or puts the old text back.
- When the local storage is lost, the id of the device is another one, and its own interrupted write is one of another device. After the person removed the file that the message names, the app or the command can go back.
- **A second `VaultWriter`,** such as after a new start of the plugin during a write, does not know the queue of the first one. When it recovers, the first one stops at its next step. Only the one call that runs at that moment can still come between. A `look` of the second one can end a write that did not change a file yet, and then the first one says `interrupted`. The window that stays in front and `close()` prevent that.
- **A call that ends very late.** Obsidian on a desktop gives up a call after one minute, and the disk can still do it later. The writer sees it when it comes before the way back reaches its step, and it sees a removed note also later. A move or a text that comes after its step went back stays, and nobody says it.
- **Two writes in one folder, and a folder without its journal, are ended by hand.** The writer does not guess which files belong together.
- **A folder of a command without its journal still counts as complete,** as in 068, because a command removes the journal to complete a write. A recovery on another machine, before a sync tool brought the journal, deletes the old files. So recover a write of a command where it ran.
- **Marks that a power loss or a sync tool takes away.** The marks and the copies are not flushed to the disk, as in 068. The recovery looks at all later steps, and goes back from the last one that is done, also when only the start of its text is there. Two notes that change places leave the names as they were. When the marks of all steps of such a circle are lost, nobody sees it. When a mark is lost and the text of its step is
  neither the old one nor a start of the new one, nobody sees it either. When all but the name of the writer is lost, the new files stay, and nobody can say more.
- **A person who makes the same text as the plan** at the place of a later step, before the recovery, sees that text go back too. The plan has the same bytes. And a file that a person makes at a new place can make the names look as after a later step. Then the recovery can name a place as taken that is not, and it changes nothing.
- A recovery that stops after all files are back does not name again what is missing. The `look` before it named it.
- **Canvases that Obsidian changes.** About half a second after a move, the core plugin Canvas writes the new path into each `.canvas` of the vault that names the file. So a canvas in `notRewritten` of the plan is changed in Obsidian. A recovery with the app moves the file back, which is a move for Canvas too. After one with the command, the canvas can keep the path of the
  new place. The preview of the plugin says that Obsidian changes canvases.
- **Another plugin that writes on each change** gives `changed` when it writes at once. *Keep* and *Go back* both work then.
- A note that another program holds at the start stops the write with that reason. Nothing is written.
- After a recovery, a file whose name was in NFD has it in NFC, because Obsidian writes each name so. No link depends on that.
- **Release `0.17.0` and older:** they stop at the new journal with an error, and put their own name into the lock. Then the command of a newer release has to recover. Without `journal.json`, they take the write for a complete one, and delete the folder with the old texts. A sync tool that brings the folder in parts can make that. So a person uses one
  release on each device.
- The preview of the plugin has to name the folders that get empty. The writer does not say it.

## Verification

- `tests/vault-write.test.ts` has a model of a vault: names in NFC with normal spaces, a disk with and without case, a `rename` that refuses, texts that stop at a byte, and the `rmdir` of a phone and of a desktop. One change has each kind of step. The app stops at each call and in each text.
  The recovery stops at each call too, two times one after the other. The files are the old ones or the new ones each time. Each call also fails once, before and after it did its work.
- Between a stop and the recovery, a person edits, shortens, moves, deletes, or makes each file. Another program saves at each call of a write, and at random calls of a recovery. No text is lost, and what is not back is named.
- The calls that run at the same time as the one of the stop end each on its own: done, not begun, or in the middle of a text. The same test says that a mark, a look at the lock, and a change are always alone.
- `tests/vault-random.test.ts` does the same with random files, changes, and stops. A second test there loses files of the work folder, mixes it with the one of another device, lets a call end late, and starts a second writer. No old text goes without a word. The model lists names in NFD as NTFS has them, and does not find them in NFC.
- `tests/vault-sync.test.ts` has one case for each point that the reviews found.
- `tests/folder-recovery.test.ts` stops the writer at each call on a real disk, and the command recovers. It also ends a command in the middle of a text. An app leaves the write of a command alone, and a command the one of a phone.
- `tests/planners-on-files.test.ts` writes each plan into a vault and into a folder, and compares the files.
- 74 parts of the writer were taken out, one at a time, such as a mark, a comparison, and the last look. A test failed for 73 of them. The other one is a second guard for two recoveries at one moment, and the first guard is enough.

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md),
[Obsidian API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts).
