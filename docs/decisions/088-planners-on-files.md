# The planners take files, and no folder

Status: 2026-12-29. Step 4 of the [plugin decision](086-obsidian-plugin.md), for
[#45](https://github.com/DeveloPassion/TypedMark/issues/45). Extends the
[engine decision](087-engine-without-node.md), the [open-collection decision](081-open-collection.md), and the
[planned-state decision](078-the-collection-as-planned.md).

## Decision

- **A plan is made from one reading.** `Reading` in `src/reading.ts` is the first argument of `planEdit`, `planCreate`, `planRepair`, `planRetype`,
  `suggestTypes`, `planSuggestions`, and `findingsOfEdit`. It has the files, the compiled schemas, the kept work on each note, whether the disk ignores case, and the
  reason why no write can start, if there is one.
- **It also says two things that the answers of today depend on:** whether Windows keeps the files, and the path of the collection. Windows takes `\` between two names and refuses some names. A canvas in a
  larger vault names a note from above the collection.
- **A reading comes from a folder or from memory.** `readingOf` in `src/folder.ts` makes one from a folder, for the CLI and the server. Its files are the ones on the disk at each question, as before.
  `OpenCollection.reading` gives one from memory. It refuses a collection that came from `load`, because `stableFiles` leaves out excluded files, links, and empty folders, and a plan must see that a place is taken.
- **The questions about names and places go to `CollectionFiles`.** `obstacles`, `listedName`, `ignoresCase`, and `collectionState` take files. A writer gives them `diskFiles`, so one implementation serves
  the plan and the last look before a write. Only a disk waits for a lock of a moment (`read` with `patient`), and knows the short names of Windows (`realName`).
- **`mark` tells what is at a path without a file.** `MemoryFiles` and `OpenCollection` have it. A `folder` stays until `delete` takes it away, also when its last file goes. Of an `unlisted` folder and of a
  `link`, only the place is known. A folder that nobody marked goes with its last file, as before.
- **`scopeOf` tells a caller what to read,** from the bytes of `typedmark.md`: the metadata directory, and whether a file or a complete folder is excluded. `isWork` knows the work folder of a writer.
  `src/snapshot.ts` and `src/collection-state.ts` use the same function.
- **`changeOf(reading, plan)` gives a change without a disk:** each file with its new and its old bytes, each file that goes with its bytes, the moves of notes and of other files, and the folders that change their case. The names are the ones
  that the folders list. It stops when something in the plan is unresolved, and when a file is not the one of the plan. `applyEdit` makes its write from it.
- **A refused plan holds no write.** Its `files`, `removed`, and `carried` are empty, and a refused `retype` has no `edit`.
- **The state follows a link on `schemas` and on `property-sets`,** because the model reads the types and the property sets through it. A change behind such a link after the plan stops the write. Before, `edit` did not see it,
  and `retype` refused each collection with such a link.
- **What writes to a folder is in one module,** `src/folder-writes.ts`. `suggest-types --write` has a plan too: `planSuggestions` chooses the notes, and `applySuggestions` writes them.
- **`retype` plans on planned files.** The converted note lies over the files of the reading, and the edit planner works on that. The result is validated as it will be after the write. Nothing is copied.
  The planner looks at the files several times. When a later look differs from the first one, the plan stops, as it did when the copy differed.
- **A form gets a type from the engine** (2026-12-30). `exportEffectiveSchema` gives each field of a type after composition and inheritance, the fields of each note with them.
  `hintsOf` gives the limits of one definition, with the values of its vocabulary, as `create` shows them in `needs`. `parseNoteLink` and `resolveNoteLink` say which note a link reaches, and
  `admittedBy` limits that to the `targets` of a field.
- **The diff is in the engine too,** in `src/diff.ts`, so the plugin shows what the server shows.

## What a caller does

It reads `typedmark.md` and gets a scope. It walks the folders, and gives each file with `set`, each folder with `mark`, and each link with `mark`. It does not walk an excluded folder, and marks it as `unlisted`. Of an excluded file
and of an attachment, the name is enough. A canvas and a base need their content, because a plan names each one that names the old place of a note; a plan that moves something stops at one without it. `reading` asks whether Windows has the files, and for the complete path of the collection. A folder without a `mark` goes with its last file, and on a disk it stays, so each folder needs one. After an event, it calls `set`, `mark`, or `delete` for that one path. After a change of `typedmark.md`, it walks again. Before a write, it compares `collectionState` of the files with the state of the plan
(`refuseChanged`).

## What differs from before

- `leftBehind` of a `retype` names links too, as the one of an edit does. A copy did not have them.
- `notRewritten` of a `retype` also names a canvas that names a note from above the collection. The path of the copy was another one.
- An attachment that nobody may read no longer stops a `retype`.
- `retype` works in a collection whose `schemas` folder is a link, as `edit` does.
- When several files would stay in a folder that changes its case, the message names the first one in the order of the names, and not in the order of the disk.

## Limits

- An unlisted folder can only be an excluded one. The model stops at another one, as it does at a folder that nobody may read.
- An excluded folder that is empty counts as one that can hold something. So a rename that changes the case of a folder around it stops in memory, and goes on from a folder.
- `MemoryFiles` folds a name letter by letter with the rules of JavaScript. A disk can have another rule for a rare letter. Then a plan stops at a name that is free on that disk.
- `MemoryFiles` follows no link. With a link on `schemas` or `property-sets`, a plan and a model from memory stop with a reason, and the CLI goes on.
- A file that goes away while a plan is made stops the plan with the error of the disk, as before.
- `adopt`, `instantiate`, `compose`, `add`, `update`, and `upgrade` still need a folder.

## Verification

- `tests/planners-on-files.test.ts` runs each planner through the bundle for a browser, with files in memory, and compares the complete plan with the one from the folder. The collection has a link, an excluded folder,
  an excluded file, an empty folder, a nested collection, and a name in NFD. The test also compares `changeOf` with the files that each write leaves, and checks that `retype` makes no file and no folder.
- A program made random collections and compared the plans and the written files with those of `0.17.0`. In 12 runs, 213 of 213 plans of edits and renames and 324 of 324 plans of a retype were the same, and so was each of the 222 written folders.
  Each plan from memory was the one from the folder.
- On twelve runs with copies of real notes, 152 steps of edits and renames and 89 plans of a retype gave the plans and the files of `0.17.0`.
- An independent review ran random collections with links, writers that were ended, four processes at the same time, and about 390,000 comparisons of single events with a fresh walk.
  No file was lost in a folder. What it found is corrected above.
- 67 calls of the CLI, half of them with `--write`, gave the output, the exit code, and the files of `0.17.0`, except the link in `leftBehind` of eight calls of `retype`.
- A plan of an edit in 2,000 notes takes 1.36 s, as the commit before (1.38 s), measured in turns in one process. `0.17.0` took 1.30 s, because it had the SHA-256 of Node.

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Note Re-typing](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/note-retyping.md).
