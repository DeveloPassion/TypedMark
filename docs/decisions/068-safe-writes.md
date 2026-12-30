# Write all or nothing, and only inside the collection

Status: implements #70 to #74, 2026-12-25, and #76, 2026-12-26. Extends the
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

A write in a vault has another journal, and the same command recovers it: see [decision 089](089-vault-writer.md).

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
- names a folder in another case than the disk does, on a disk that ignores case, unless
  the folder changes its case in the same plan: the
  model has the name on the disk, so links would not reach the note, and a pattern of
  `exclude_paths` would not match the path as it was given

The plans of `update` and `add` work on a copy without links and nested
collections, so they also look at the collection itself. The plan of `retype` did too, until
[decision 088](088-planners-on-files.md). The write looks once more.
`./A.md`, `Inbox//A.md`, and `Inbox/../A.md` get one normalized form first.

## A name that changes only its case

On a disk that ignores case, the file at `Inbox/n.md` is the note `Inbox/N.md` itself. A
target is free when the file that is there leaves in the same plan (#76). Two files whose
targets differ only in case stop the plan on such a disk.

Two names can have one lowercase form while the disk keeps them apart, such as `Straße.md`
and `STRAẞE.md`. Two such files do not stop the plan when both stay, or when both go from
one folder to another under the names that they have.

A note folder changes its case in one rename of the folder (`recased` in the plan). The
disk finds each file under both names of the folder, so the rest of the write does not
change, and a recovery renames the folder back. Each folder on the way is compared by
itself, so `inbox/n.md` can become `Inbox/Other.md` in one rename. The folder changes only
as a whole: when a note, an excluded file, or a link would keep the old path, the plan
stops with `ER-14`. Folders that hold only empty folders go with it.

`update` still refuses a path that changes only its case, or the case of a folder.

## Smaller changes

- `rename` moves a note that has no type (`ER-7`). Only an assignment needs one (`ER-12`).
- The copy that `retype` validates leaves links out, because the model does not follow
  them (`CM-547`) and Windows asks for a privilege to create one. Corrected by
  [decision 088](088-planners-on-files.md): `retype` makes no copy any more, and `leftBehind` names a link.
- Every finding has the normalized path (`CR-33`), and `view` finds a metadata directory
  whose name has the other Unicode form.
- `leftBehind` of an edit also names excluded files, links, and nested collections that
  stay when a note folder moves (`ER-18`). A folder that is excluded as a whole is named
  once.
- `validate` prints a notice on standard error for a note that exists in both Unicode
  forms. It is no finding of the report: no rule of the specification covers it.
- A write that stops is printed as JSON on standard error, and the exit code is 1.

## Limits

- Corrected by [decision 078](078-the-collection-as-planned.md): the digests covered only the
  notes that the plan writes, so a change of another note was not seen.
- A folder of the collection that is a mount of another disk cannot take part in a write,
  because a rename does not cross disks. The write stops and restores.
- Another program can still save a note in the instant between the last comparison and the
  rename. On another machine, a write in a synced folder is not seen as running.
- After a power loss the copies can be incomplete, because only the journal is flushed. A
  recovery compares each copy before it uses it. It names each file that it cannot
  restore, and puts the others back.
- On a disk that ignores case, a folder cannot change its case when a file from another
  folder arrives and every file in it leaves for other folders.
- Where the disk keeps two names with one lowercase form apart, a note still cannot take
  the one beside the other. Two folders with such names do not move together either.
- The plan of `update` works on a copy without excluded files, so its `leftBehind` does not
  name them.
- `suggest-types --write` changes one note at a time. It refuses to start beside an
  interrupted write.

## Verification

`tests/journal.test.ts` lets each single disk operation fail, stops the process at each of
them, and stops the recovery too; the old files come back each time.
`tests/safe-writes.test.ts` covers the commands. No golden vectors: writer behavior is
outside the vector contract, as in [decision 040](040-edits-and-renames.md).

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md).
