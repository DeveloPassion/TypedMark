# Expansions made again, the files of an interrupted write, and links in an update

Status: 2026-12-31. Extends the [vault writer decision](089-vault-writer.md) and the [refresh decision](076-create-and-refresh.md).

This record has the choices for three questions of callers: which command brings an outdated expansion back, which files an interrupted write puts back,
and which links reach another file after an update.

## An outdated expansion

- **`refresh` is a command of its own, and `RHT-164` gets no `fix`.** A person makes an expansion outdated when they write between its markers, or when they change what it reads
  in another editor. No writer can tell these two apart, and the text of the person is lost in both. `repair` without a scope does every fix of the collection, and `validate` shows a fix as something that is safe to take. So a
  repair leaves the expansion, and `repair --rule RHT-164` stays empty.
- **One request names what it changes:** one expansion of a note, all of a note, or all of the collection. An id is unique only in its note, so `--expansion` needs `--note`. This is the explicit request that `RHT-156` asks for, so `manual`
  expansions are in it.
- **The preview has the difference of each file.** `planRefresh` gives the plan of an edit, so `diffOf`, `changeOf`, and each writer take it as it is. An app can show `diffOf` at the finding, and write the same plan after it.
- **`once` and `once_and_eject` stay** (`RHT-158`). One that a person names is a reason in `unresolved`. In a request for a note or for all, they are left out without a word. A pending expansion of a note that exists breaks `RHT-162`, and it is in
  `notEvaluated`: to fill it is another request.
- **The rounds are those of each write.** An expansion can read what another one shows, so the refresh reads the collection again until all are current, with the limits of `refreshExpansions`. An `auto` expansion that was current and gets stale by
  the refresh follows (`ER-47`). One that was outdated before, and that nobody asks for, stays. A `manual` one that gets stale is in `findings`.
- **What gets no text is in `notEvaluated`, and the others are done.** The source fails, the text would change how the markers are read, or the text changes what its own source reads.
- **No time changes.** `MN-303` says that a refreshed expansion does not refresh `updated_at`, so `planRefresh` takes no clock.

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

- `tests/plan-refresh.test.ts`: each scope, each mode, a list that reads another list, the reasons in `notEvaluated`, the lines and the time that stay, and the writes in a folder and in a vault. `tests/mcp-plans.test.ts` has the operation of the MCP server.
- `tests/interrupted-files.test.ts`: each kind of entry, a circle of names, a folder, a mark without its move, and a sweep over the stops of three writes with lost marks and with what a person did to each file since then.
- `tests/vault-fixture.ts`: each recovery in the tests of the vault writer compares the files before and after it with the list, also in 3,000 random changes with random stops.
