# A write checks the collection that the plan read

Status: 2026-12-28. Implements [#106](https://github.com/DeveloPassion/TypedMark/issues/106).
Extends the [safe-writes decision](068-safe-writes.md).

## Decision

- **A plan depends on the complete collection.** Which note a name reaches, the next number of
  a sequence, and whether a value is unique come from all notes. The digests of the notes that a
  plan writes did not show a change of another one. So two processes could take the same number,
  or one could give a name that the link of the other one used to a new note.
- **Each plan keeps the state of the collection** (`src/collection-state.ts`): the digest of
  `typedmark.md`, of each Markdown file in the metadata directory, and of each note, and the path
  of each other file. An attachment counts only by its path, because links reach it and no rule
  reads what is in it. A file of the metadata directory that nobody may read counts as such. Only a command that
  needs it stops.
- **The plan takes the state before it reads anything else.** A change during the plan is then a
  change after it. The digests of the notes come from the model itself. `retype` plans on a copy,
  and stops when that copy is not what the model read. Corrected by [decision 088](088-planners-on-files.md):
  it looks at the files again in place of a copy, and stops for the same reason.
- **The write compares when it has the lock.** `writeFiles` calls `check` after the work folder
  keeps each other writer out, and before anything changes. Any difference stops the write with
  `ER-14` and the first five paths, and the message says to make the plan again. This applies to
  `create`, `edit`, `rename`, `retype`, `update`, `add`, and `upgrade`.
- **Any difference stops, also one that cannot matter.** To know whether a change matters is the
  plan itself. A new plan costs one to two seconds for 2,000 notes and about ten for 20,000, and a
  wrong write can stay unseen.
- **What the model does not read does not count:** excluded paths, links, and nested collections.
  In a `.git` that no pattern excludes, only Markdown files count, because the model takes them
  for notes. Git changes the others all the time.
- **`suggest-types --write` checks a type before it writes it.** It wrote the type first, and put
  the old text back after an error, also over a text that somebody had saved since. It now
  validates the note in memory, and writes through the journal with the same comparison. It still
  writes one note at a time, so a refusal leaves the types that it wrote before.
- **The lock comes and goes in one step** (`src/work-folder.ts`). A writer prepares the work folder
  beside its place with its name in it, and a rename makes it the lock. After the write, a rename
  takes it away. Before, the folder had no name for an instant at the start and the end. Another
  process then gave the wrong advice to recover, and a recovery at that moment could take the
  folder of a running write. A recovery now takes the name of the stopped process away first, and
  puts it back when it is the name of another one. A folder that a stopped process left beside the
  lock goes with a later write, after ten minutes when it has no name.
- **Windows and Linux on one machine do not see the processes of each other.** The lock names the
  system too. A write or a recovery on the other system stops, and says what to do. An app in a vault names its device: see [decision 089](089-vault-writer.md).

## Cost

The names take 0.02 s for 2,000 notes of 2.5 KB and 0.15 s for 20,000. The comparison before the
write reads each note once more: 0.08 s and 0.8 s. Reading the model takes 1.3 s and 9 s.

## Limits

- The tool does not make the plan again by itself. The new plan can give another path or another
  number, so the caller sees it first.
- Another program, such as an editor or a sync tool, does not know the lock. It can still save
  a note between the comparison and the last rename. For the notes of the plan, the digests
  still stop that; for the other notes nothing does.
- A collection that a sync tool changes all the time can refuse several plans, one after the other.
- When another write fails during the plan and puts its files back, the state is the same again.
  The digest of each note shows a text of that time, but not a schema that `update` had replaced.
- The model reads schemas and property sets through a link on the metadata directory's folders. The
  state did not follow that link, so a change behind it was not seen. Corrected by
  [decision 088](088-planners-on-files.md): the state follows it.
- When another program holds a file of the work folder at the end of a write, that folder stays. The
  write is complete, and `update --recover` only removes the folder.
- On another machine, a write in a synced folder is seen only when its files arrive.

## Verification

`tests/work-folder.test.ts` has the lock, with writers and a recovery in several processes.
`tests/collection-state.test.ts` has the three cases of #106, three processes that create notes
at the same time, and for each writer a change of each kind of file.
No golden vectors: writer behavior is outside the vector contract, as in
[decision 040](040-edits-and-renames.md).

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md).
