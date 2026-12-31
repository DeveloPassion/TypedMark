# Expansions made again, the files of an interrupted write, and links in an update

Status: 2026-12-31. Extends the [vault writer decision](089-vault-writer.md).

This record has the choices for three questions of callers: which command brings an outdated expansion back, which files an interrupted write puts back,
and which links reach another file after an update.

## The files of an interrupted write

- **`VaultWriter.look` gives `files`,** beside `recovery`: each file that the way back changes, by its place before the write. `now` is its place at this moment, when that is another one. `created` marks a new file that goes away, and `folder` a folder that got another name and goes back with
  everything in it.
- **The list comes from the way back itself.** The look plans each step of the recovery already, and the list is what these steps do together. So it is not a second reading of the journal that can say something else. A file that is back already, that a person put back, or that the write did not come to is not in it. Two moves of one file through a
  place in between are one entry.
- **A move with a mark but without the move is no entry.** A write notes a step before it does it. When it stops between the two, only the places on the disk show that nothing moved. A reader of the marks alone names such a note, although it stays.
- **A file without a place has no `now`.** The write keeps a removed file in its own folder, and a person can have removed one since then. Both come back at `path`. A file that cannot come back is in `missing` of `recovery`, and not here.
- **Two entries can have one `path`.** A note that moves away can make room for a new one, and then the new one goes away and the old one comes back.
- **With `taken`, the list has what goes back when these places are free.** Nothing goes back before that. When both places of a file have a file at the step where the write stopped, nobody can tell which of the two it is. Then both are in `taken`, and the file is not in the list. So a caller looks again when the
  places are free.
- **A write of a command has no list.** Only the command puts it back, and an app sees only the reason (`ER-14`).

## Verification

- `tests/interrupted-files.test.ts`: each kind of entry, a circle of names, a folder, a mark without its move, and a sweep over the stops of three writes with lost marks and with what a person did to each file since then.
- `tests/vault-fixture.ts`: each recovery in the tests of the vault writer compares the files before and after it with the list, also in 3,000 random changes with random stops.
