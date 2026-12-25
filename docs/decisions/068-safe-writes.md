# Write all or nothing, and only inside the collection

Status: implements #70 to #74, 2026-12-25. Extends the
[edits decision](040-edits-and-renames.md), the
[updates decision](058-collection-updates.md), and the
[names-on-disk decision](067-names-on-disk.md).

## One journal for every writer

`ER-14` asks that an edit writes everything or nothing. `update` had a journal, but
`edit`, `rename`, and `retype` had not: a failure in the middle left the files that were
written before it. `src/journal.ts` now has the only code that changes the files of a
collection for these commands and for `add`.

- The new contents, copies of the old ones, and the journal go to `.typedmark-update/`
  first. A failed write puts every file back.
- When the process stops, the folder stays. Each next plan refuses to start, and
  `update <collection> --recover` puts the files back, whichever command was interrupted.
- The work folder names the process that writes. While that process lives, no other write
  and no recovery starts.
- Each file is compared again directly before it is replaced. A removed note moves into
  the work folder first, so a text that was saved at the last moment can come back.
- Files that a note folder carries are not read or copied. They wait in the work folder
  while the change is written, so two of them can swap places. A marker tells a recovery
  whether they were still leaving or already arriving.
- A plan has the digest of each note that it writes or removes, as the model read it. If a
  note changed or went away since, or a file took a target, the old files stay or come back.
- A recovery replaces no file that somebody edited since. An edit of a file that the write
  had not reached stays, and the recovery names it. An edit of a file that was written
  already stops the recovery before it changes anything, and the message says what to do.
- A read-only note gets its new text and stays read-only, also when it moves.
- A note that is not valid UTF-8 stops the plan when its text must be written.

After the journal is gone the change is complete. A folder that cannot be removed then is
no failure.

## A target stays in the collection

A note that leaves the collection breaks each link to it, and no report shows it. The plan
of `edit`, `rename`, and `retype` stops with `ER-14` and a reason when a target:

- is an absolute path, or leads out with `..`
- does not end in `.md`, or is named `typedmark.md`
- is in the metadata directory or the work folder, or matches `exclude_paths` (`CM-548`)
- is below a link, a file, or a nested collection (`CM-545` to `CM-547`)
- has a name that Windows reads as something else, on Windows only (`NTS-154`)
- names a folder in another case than the disk does, on a disk that ignores case: the
  model has the name on the disk, so links would not reach the note, and a pattern of
  `exclude_paths` would not match the path as it was given

The plans of `retype`, `update`, and `add` work on a copy without links and nested
collections, so they also look at the collection itself. The write looks once more.
`./A.md`, `Inbox//A.md`, and `Inbox/../A.md` get one normalized form first.

## Smaller changes

- `rename` moves a note that has no type (`ER-7`). Only an assignment needs one (`ER-12`).
- The copy that `retype` validates leaves links out, because the model does not follow
  them (`CM-547`) and Windows asks for a privilege to create one.
- Every finding has the normalized path (`CR-33`), and `view` finds a metadata directory
  whose name has the other Unicode form.
- `leftBehind` of an edit also names excluded files, links, and nested collections that
  stay when a note folder moves (`ER-18`). A folder that is excluded as a whole is named
  once.
- `validate` prints a notice on standard error for a note that exists in both Unicode
  forms. It is no finding of the report: no rule of the specification covers it.
- A write that stops is printed as JSON on standard error, and the exit code is 1.

## Limits

- The digests cover the notes that the plan writes. A note that gets a new link to a moved
  note after the plan is not seen.
- A folder of the collection that is a mount of another disk cannot take part in a write,
  because a rename does not cross disks. The write stops and restores.
- Another program can still save a note in the instant between the last comparison and the
  rename. On another machine, a write in a synced folder is not seen as running.
- After a power loss the copies can be incomplete, because only the journal is flushed. A
  recovery compares each copy before it uses it. It names each file that it cannot
  restore, and puts the others back.
- The plan of `update` works on a copy without excluded files, so its `leftBehind` does not
  name them.
- On a disk that ignores case, a note cannot change only the case of its name. Give it
  another name first. The message says so.
- `suggest-types --write` changes one note at a time and does not use the journal. It
  refuses to start beside an interrupted write.

## Verification

`tests/journal.test.ts` lets each single disk operation fail, stops the process at each of
them, and stops the recovery too; the old files come back each time.
`tests/safe-writes.test.ts` covers the commands. No golden vectors: writer behavior is
outside the vector contract, as in [decision 040](040-edits-and-renames.md).

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md).
