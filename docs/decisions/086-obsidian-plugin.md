# An Obsidian plugin, also on a phone

Status: design, 2026-12-29. Step 1 is built: see the [engine decision](087-engine-without-node.md). So is step 4:
see the [planner decision](088-planners-on-files.md). And step 5: see the [vault writer decision](089-vault-writer.md), which corrects a few
points below. The engine has the tick of step 8 too: see the [decision about edition 0.5.0](092-edition-0.5.0.md), and moves in a view: see the [decision about moves](093-moves-in-a-view.md). Changed on 2026-12-30: a phone only reads. Decides [#45](https://github.com/DeveloPassion/TypedMark/issues/45) and
[TypedMarkSpecification#185](https://github.com/DeveloPassion/TypedMarkSpecification/issues/185). The rest is not built.
Extends the [safe-writes decision](068-safe-writes.md), the [planned-state decision](078-the-collection-as-planned.md), and the
[open-collection decision](081-open-collection.md).

## The question

The plugin needs the engine where there is no Node and no folder on a disk. Reading works there since
[081](081-open-collection.md). The planners take the path of a folder, and `src/journal.ts` writes with `node:fs`.

A test bundled the engine of `0.17.0` for a browser, with stand-ins for the Node modules and all files in memory. The planners
of `edit`, `rename`, `repair`, and `create`, and `view`, gave their answers there without a change. Only `retype` stopped, because
it makes a copy in the temporary folder. So a planner needs the answers of a disk, and not a disk.

## A phone only reads

- **The plugin writes on a computer only.** On a phone it shows the findings and the saved views, makes no plan, and says why.
- **The reason:** nobody will test it on a phone. What this record says about the file calls there is from the code of Obsidian and not from a phone. An error in a writer costs notes, so no writer runs where nobody looked.
- **Step 2 of the build, the test on a phone, is dropped.** So nobody knows how long a phone takes for a model. The table below has a page with a slow processor, and no phone.
- **What the engine has for a phone stays,** because it is built and tested with a model: the lock that names a device, the free name for a change of case, and no removal of a folder with something in it. Nothing new is added for it. Where this record tells what a phone would do in a write, it is the reason for these parts.

## The engine

- **One engine, and one entry without Node.** `src/engine.ts` exports what the plugin uses: `OpenCollection`, `SchemaRegistry`,
  the functions of `src/read.ts`, `presentView`, the planners of `create`, `edit`, `rename`, `repair`, `retype`, and
  `suggest-types`, the diff, and the writer below. `adopt`, `instantiate`, `compose`, `add`, `update`, `upgrade`,
  and the MCP server stay outside: they read folders of systems, and the CLI has them.
- **A planner takes files, and no folder.** Its first argument becomes a reading: `CollectionFiles`, the compiled schemas, the
  kept work, and the reason why no write can start, if there is one. The CLI and the MCP server make a reading from a folder,
  and the plugin from memory. The four questions of `CollectionFiles` are enough for `src/names-on-disk.ts` and
  `src/collection-state.ts`.
- **`MemoryFiles` learns what a planner asks of a disk.** It gets links, folders that are empty, and folders that nobody listed, such as an excluded one.
  `OpenCollection` takes them too. Today it has files only, so an emptied `projects` would be gone in memory, and a plan for `Projects/`
  would be wrong on a disk that ignores case. `MemoryFiles` folds each letter by itself ([088](088-planners-on-files.md)). For a rare letter with another rule on the disk, the look at the disk before the write finds a taken name.
- **`retype` plans on planned files,** as `src/first-type.ts` does. It copies nothing any more, on a disk either.
- **A plan becomes a change without a disk.** `changeOf(reading, plan)` gives the files with their old and new bytes, the moves of notes and of carried files,
  and the folders that change their case. The plan has only digests, so the old bytes come from the reading.
  `writeFiles` takes the change on a disk, and the writer below in a vault.
- **No stand-ins in the product.** The modules behind the entry use `Uint8Array` and not `Buffer`, and small functions of their own for paths,
  equality, IP addresses, and the key of `src/note-cache.ts`. A random id comes from `crypto`, which a browser has. SHA-256 comes from `@noble/hashes`, because the one of a
  browser is asynchronous. For 4 MB it took 35 ms.
- **CI holds the border.** One job bundles the entry for a browser, and fails on each `node:` import, on `Buffer`, and on `process`. It then runs the
  golden vectors through that bundle with files in memory, and compares the reports.
- **No syntax that iOS 16.4 lacks.** One regular expression that WebKit cannot read stops the complete file. `Map.groupBy` in `src/read.ts` is
  newer than that, so it goes.

## The plugin

- **A repository of its own,** `DeveloPassion/obsidian-typedmark`, from the plugin template. It takes the engine as a Git
  dependency on a tag, and the JSON Schemas from the specification at the commit that the CI of that tag pins. Both are in the plugin file, so a
  collection needs no schemas, and nothing is downloaded. One set serves all lines ([071](071-line-0.2.md)). No npm package is published.
- **The engine runs in a worker,** made from text in the plugin file. A plan for 2,000 notes takes 0.6 s on a desktop and several
  seconds on a phone, and the editor must not stop for that. A worker can also be ended when a regular expression of a query never
  ends. It gets bytes and gives data, and never sees Obsidian.
- **It works for the collection of the active note,** the nearest folder above with a `typedmark.md` (`CM-545`). Without one, it
  does nothing.
- **It loads what the CLI reads.** Obsidian leaves hidden files out of its index, and the format does not (`CM-549`). So
  the plugin walks the folders with the adapter. A folder that `exclude_paths` leaves out completely is one entry that nobody listed, and of another excluded file
  only the name is given, except for a canvas and a base. After a change of `typedmark.md`, the plugin walks again. In a vault that is a
  collection, the README files of other plugins in `.obsidian` are notes, as they are for the CLI. The plugin says how to exclude
  `.obsidian/**` and `.trash/**`, and does not change the configuration.
- **Two things come from a look at the disk:** whether it ignores case, with a question for `TYPEDMARK.MD`, and on a desktop the real names and the links.
- **Bytes, and not text.** It reads with `readBinary`, because `read` replaces wrong UTF-8 without a word.
- **Changes come from the events of the vault.** For the metadata directory, there is only the undocumented event `raw`. So the
  plugin also reads that directory and `typedmark.md` again before each plan.
- **A new model starts one second after the last change,** and never while another one is made.
- **Writes are off until the person turns them on, for each computer.** A phone has no such choice. The choice is in the local storage of the vault, because the settings of
  a plugin go to other devices. Each write shows its diff first, as `apply` of the server does.

### The metadata directory is hidden or visible, as the person chooses

- **Both work, on each platform.** The plugin reads a hidden directory through the adapter, so it needs no other plugin for that. `.typedmark` stays the default.
- **The choice is `metadata_directory` in `typedmark.md`,** which can be any name. The plugin has no value of its own for it, because the CLI, the MCP server, and each device
  must find the same directory.
- **The settings of the plugin show the name and change it.** A change renames the directory and writes the new value, in one write with a preview. It works in both directions. The engine gets a small planner
  for it, which refuses a name that is taken. Until that release, the person does both by hand. The engine has it now: see the [decision about this name](090-name-of-the-metadata-directory.md).
- **What the choice changes.** Obsidian Sync does not copy a folder whose name starts with a dot, except its own. So with Obsidian Sync, a phone gets the
  notes and no types from a hidden directory. A sync tool that copies hidden folders has no such problem. A visible directory shows the types as notes in Obsidian, and its excluded files can hide them.
- **When `typedmark.md` is there and the directory is not,** the plugin gives no findings, and says why, with both ways out: another sync tool, or a visible name. It changes nothing by itself.
- **A plugin can show hidden folders in Obsidian,** such as [Hidden Folders Access](https://github.com/dsebastien/obsidian-hidden-folders-access) on a desktop. Then Obsidian has a file object and events for the files there.
  The plugin takes a file once, also when the index and the walk both have it. It writes through the vault when there is a file object, and through the adapter when there is none. Such a plugin does not
  change what Obsidian Sync copies.

## Writes in a vault

- **One writer, and Obsidian does the work.** `src/vault-write.ts` in the engine writes a change through a small asynchronous interface: list, read,
  write, create, compare and write, move, and remove. In the plugin, Obsidian answers it. On a desktop, `writeFiles` would also work, but a note that
  it moves is a deleted and a new note for Obsidian, so its tab closes.
- **The guarantee is that of [068](068-safe-writes.md): all or nothing, also after a stop.** The way is another one, because a vault
  cannot replace a file in one step. `rename` refuses a target that exists, and `write` can leave a half of a text. An app can be ended at any moment.

  1. Save each open editor of the collection that has something new, and wait until the worker has all changes. A save of another one writes LF into a note with CRLF. An editor can have something new again later, so the plugin looks again directly
     before it changes or moves a file ([089](089-vault-writer.md)).
  2. Plan, and show the diff. When the person accepts, go on. The window stays in front until the end, so nobody types in a note.
  3. Take the lock: the folder `.typedmark-update` in the root of the collection, with the protocol of
     [078](078-the-collection-as-planned.md). The CLI and the MCP server on that desktop see it.
  4. Compare the collection with the state of the plan, and look at each target on the disk. Any difference stops the write (`ER-14`).
  5. Put the journal into the work folder, under another name, and then all old and new bytes. A rename gives the journal its own name. Without that name, nothing has changed yet.
  6. Do the steps of the journal, one after the other: move a file or a folder that changes only its case, write a changed text, create a note. A note that goes moves into the work folder.
     A folder that is missing comes before the step that needs it, and is no step. Before each step, an empty file whose name has its number says that it starts.
  7. Read each target again. Of a carried file, only its place is looked at. When all is as planned, a rename of the journal to `complete` completes the change. Then the folder goes. A folder without a journal is never a complete write, because a sync tool can bring the texts before the journal.
     When a note has another text, the plugin names it and asks. *Keep* completes the change, and the next model shows the findings. *Go back* is a recovery.
     A plugin that writes a time into each changed note makes this usual.

- **When a step fails, the writer goes back at once,** without a question. When the text was not the old one, or the target was taken, it first notes that this step did not
  begin. So this file stays as it is, and the steps before it go back.
- **A step has one file and one change.** The target of a move is free before it. So a circle of moves, and a move that changes only the case, take two steps, with a
  free name beside the target. This name is in the journal. A phone needs this also for one file, because Obsidian takes the file itself for a taken target there.
- **A text is compared and replaced in one call.** `process` reads the note, gives its text to a function, and writes the
  answer, and no other write of the app comes between. The function throws when the text is not the old one, and then nothing is written.
- **A move is `Vault.rename`,** which keeps the tab and changes no link. `FileManager.renameFile` would change the links too, and the
  plan has them already. Obsidian usually has no file object for a note in a hidden folder. Then the adapter does both.
- **A recovery goes back from the last step that started.** The steps before it are done, and the ones after it did not begin.
  - A file of a step that did not begin stays as it is, with each edit.
  - The last step can be done or not. Of a move, one of the two places has the file. A text can be the old one, the new one, or the start of the new one. The bytes are compared, because
    a cut can be in the middle of a character. Only in this one note, the start of a text counts as half-written. The recovery shows it before it puts the old text back.
  - Before it changes anything, the recovery looks at each step that it takes back. When somebody took a place that a file must go back to, or both places of the last move have a file,
    it changes nothing and names them.
  - In a step that is done, another text than the new one is an edit of somebody. The recovery changes nothing, and names the note. When the person agrees, it copies the edited text into a
    text file in the folder of the plugin, names that file, and goes on. An edit in a note that only moved goes back with the note.
  - A missing file is no edit. Its old bytes come back when the work folder has them, and otherwise the recovery names it and goes on. A missing folder is made again.
  - A recovery notes each step that it puts back, and a text also before. So it can stop and start again. A step that is back counts as one that did not begin, and in the step of the stop, the start of the
    old text counts as half-written too.
- **The person starts a recovery.** Until then, the plugin still reads, with a notice that has the button, and it makes no plan. A write that left nothing to put back ends without a question ([089](089-vault-writer.md)).
- **One operation at a time for a collection.** The writer waits between its calls, so the plugin could take its own running write for an interrupted one. A queue in
  memory stops that. A lock of this device without an operation in the queue is an interrupted write, also one of an earlier run. When the writer gives up, it puts an empty file `done` beside its name in the lock,
  so the CLI can recover while Obsidian runs.
- **The journal has a new form,** which `update --recover` of the next release reads too. Release `0.17.0` stops at it with an error, and keeps
  the folder with all texts, but only while `journal.json` is there. A test showed both. Without that file, `0.17.0` takes the write for a complete one and deletes the folder, with the only copy of each removed note.
  The plugin recovers only its own writes. For a write of the CLI, it names the command. For a work folder that names no writer, it asks whether another device writes.
- **The lock names a device.** A phone has no process id, and `0.17.0` takes such a lock for an interrupted write. The next release says
  that another device writes.
- **What the comparison reads.** It is every note, because other programs write there. The writer can also ask the disk for the time and the size of a note that is not in the plan, and compare them with the ones from before and after the reading that the model has.
  The index of Obsidian is no answer, because it hears of a change at the same moment as the model.
- **Folders stay.** An emptied folder stays, and the preview names it. After a recovery, a new folder stays, empty. In Obsidian 1.16.2, `rmdir` on a phone deletes a folder with everything in it, also when the
  caller asks for an empty one only. On a desktop, the same call always fails.
- **A name that Obsidian changes is refused.** Obsidian writes a normal space for a no-break space, so a new note would not have the name that the links use.

## Who changes links after a rename

One action has one writer of links, except in a canvas.

- **A rename with the command of the plugin** is a plan of the engine. Obsidian changes no link in a note.
- **A canvas is changed by Obsidian,** also after such a rename. The core plugin Canvas writes the new path into each `.canvas` of the vault that names a moved file, about half a second later. The preview says so. For the CLI, which changes no canvas, `notRewritten` names them.
- **A rename in the file list or the title of Obsidian** stays with Obsidian and its setting for links. The plugin only shows the findings after it, such as a name
  that does not fit the title.
- **Notes outside the collection** can link into it when the collection is a folder of the vault. The engine does not know them. The preview
  of a rename lists the ones that reach a moved note, from the link index of Obsidian. It does not change them.

## A checklist item needs no identity

This answers part 1 of TypedMarkSpecification#185, and gives part 4 its form.

- **Nothing is written into the note.** An id such as `^a1b2` in each item would change notes that nobody edits, and people would see it.
- **A row knows its item by its place in one text:** the path of the note, the digest of that text, and `line`.
- **When the note has another text, nothing is written.** The view shows the new rows, and the person ticks again. No search looks for the item in the new text. Two items
  can have the same text, status, and heading, and after an edit the wrong one can stand at the line, or be the only one that is left.
- **After its own write, the plugin makes the new model at once,** and the view takes no tick until it has the new rows. So two ticks in one note work, one after the other.
- **One character changes,** the one between the brackets. The rest is a write like each other one: `updated_at` (`MN-303`), and the expansions that become
  stale (`ER-47`).
- **Edition 0.5.0 allows it,** in the extension `typedmark:items`, so Core does not grow (`ITM-20` to `ITM-24`). `text`, new items, and moves of items stay read-only.
  The engine has it since then: `presentView` gives the path, the line, and the digest of each row of items and says which columns are `writable`, and `planItemStatus` makes the plan.
  A refusal because of another text has the rule `ITM-22` (`CHANGED_ITEM`), so the plugin makes the view again and shows no error.

## Measurements

The test bundle has 0.94 MB, and 0.3 MB when it is compressed. The collections are synthetic, with 2 KB for each note and links in both directions.
Chrome on one Windows machine, in a worker, and in a page with the processor slowed down four times:

| | 500 notes | 500, slowed | 2,000 notes | 2,000, slowed |
| --- | --- | --- | --- | --- |
| Compile the JSON Schemas | 0.3 s | 1.4 s | 0.5 s | 3.7 s |
| The first model | 0.3 s | 1.8 s | 1.7 s | 23.6 s |
| The model after a change | 0.05 s | 0.4 s | 0.3 s | 1.7 s |
| The plan of an edit | 0.1 s | 1.4 s | 0.6 s | 7 s |
| The plan of a creation | 0.2 s | 2.0 s | | |
| A view | 0.1 s | 0.7 s | 0.3 s | 3.2 s |

Each number is from one run. The slowed page is no phone, and the time to read the files is not in it.

## The order of the build

The build started on 2026-12-29. Each step can be released by itself.

1. **Engine: the entry without Node,** with the CI job, for the model, the read functions, and `presentView`.
2. **Dropped on 2026-12-30: the test on a phone.** Nobody will do it, so a phone only reads.
3. **Plugin 0.1: read.** Findings of the note and of the collection, and the saved views. On a phone, all later releases do this too, and no more.
4. **Engine: planners on files, `changeOf`, and `retype` without a copy.** The comparison with the old version on real notes comes before the merge.
5. **Engine: the writer for a vault,** its recovery, and the new journal in the CLI.
6. **Plugin 0.2: create a note.** A creation can change other notes, because a link can have an inverse, so it needs step 5 completely.
   While the Obsidian Starter Kit plugin is on in the same vault, whatever its version, this plugin only reads, so that two plugins never write one note. The other plugin does not change.
7. **Plugin 0.3: change notes.** The button for a finding with a `fix`, the type of a note, its values, and the rename. The settings also change the name of the metadata directory.
8. **Edition 0.5.0 and plugin 0.4: tick an item in a view.**

## What was not chosen

- **Stand-ins for `node:fs` in the plugin.** The test did that, and it works today. Then a new call of `node:fs` in a planner fails only on a phone, and
  no type says so.
- **A phone that writes.** It was the plan, because new notes start on phones. It needs a test on a phone, and there is none.
- **`writeFiles` in the plugin.** Obsidian takes a note that it moves for a deleted and a new one.

## Limits

- Obsidian gives each name in NFC, and a normal space for a no-break space. So a file with a no-break space has another path there, and two files that differ only in that are one. On a
  desktop, the plugin takes the names from the disk, and does not write to such a file. On a phone it cannot see the difference.
- The adapter follows links, and the format does not (`CM-547`). On a desktop, the plugin asks the disk which entries are links. On a phone, it
  takes each entry for a file or a folder.
- A read-only note stops a write, because Obsidian cannot change it. The other files go back.
- After a power loss, a copy in the work folder can be incomplete, as in 068. The recovery compares each one with its digest.
- Two devices can write at the same time. A sync tool brings the changes together later, and only the next model shows it.
- The plugin sets no type of a property in Obsidian, because Obsidian has one type for each name in the complete vault. A date can look like a text there.
- Another window or another plugin can save an old text over a new one during the write. The last look in step 7 finds that, and a save after it is not seen.
- When the person shortened exactly the note that was being written at the stop, the recovery cannot tell this from a half-written text. So it shows it first.
- What this record says about `rename`, `rmdir`, `process`, and names is from the program code of Obsidian 1.16.2. On a phone, that code calls a native part, which nobody read here.
  So what a stop leaves of a text there is an assumption, and this is why a phone only reads. On Windows, a review tried the calls in a real Obsidian. On macOS and Linux, nobody did.

## Verification

For the writer, the tests of 068 count: each call of the interface fails once, the process stops at each one and in the middle of
each write, and the recovery stops too. The interface in the tests behaves like the adapter of a phone: no replacement by `rename`, a text
that is written in two parts, also in the middle of a character, and a recursive `rmdir`. Between a stop and the recovery, a person edits, shortens, moves, or deletes a note of each step. One more test makes a write in a vault and one on a disk from the same plan, and compares the collections.

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md),
[Task Items](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/items.md),
[Obsidian API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts),
[Obsidian Sync: files that are not synced](https://obsidian.md/help/sync/settings).
