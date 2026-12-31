# Expansions made again, the files of an interrupted write, and links in an update

Status: 2026-12-31. Extends the [vault writer decision](089-vault-writer.md), the [refresh decision](076-create-and-refresh.md), and the [decision about edition 0.5.0](092-edition-0.5.0.md).

This record has the choices for three questions of callers: which command brings an outdated expansion back, which files an interrupted write puts back,
and which links reach another file after an update.

## An outdated expansion

- **`refresh` is a command of its own, and `RHT-164` gets no `fix`.** A person makes an expansion outdated when they write between its markers, or when they change what it reads
  in another editor. No writer can tell these two apart, and the text of the person is lost in both. `repair` without a scope does every fix of the collection, and `validate` shows a fix as something that is safe to take. So a
  repair leaves the expansion, and `repair --rule RHT-164` stays empty. The finding names `refresh`.
- **One request names what it changes:** one expansion of a note, all of a note, or all of the collection. An id is unique only in its note, so `--expansion` needs `--note`. This is the explicit request that `RHT-156` asks for, so `manual`
  expansions are in it.
- **The preview has the difference of each file.** `planRefresh` gives the plan of an edit, so `diffOf`, `changeOf`, and each writer take it as it is. An app can show `diffOf` at the finding, and write the same plan after it. The command shows every text, however long. The MCP server keeps its limit of 40,000 characters, and says what to do
  about a file without its text. An app gives `diffOf` its own limit, or shows which files have no `parts`.
- **`once` and `once_and_eject` stay** (`RHT-158`). One that a person names is a reason in `unresolved`. In a request for a note or for all, they are left out without a word. A pending expansion of a note that exists breaks `RHT-162`, and it is in
  `notEvaluated`: to fill it is another request.
- **The rounds are those of each write.** An expansion can read what another one shows, so the refresh reads the collection again until all are current, with the limits of `refreshExpansions`. An `auto` expansion that was current and gets stale by
  the refresh follows (`ER-47`). One that was outdated before, and that nobody asks for, stays. A `manual` one that gets stale is in `findings`.
- **What gets no text is in `notEvaluated`, and the others are done.** The source fails, the text would change how the markers are read, or the text does not settle. A limit of rounds or of characters cannot tell an expansion that reads its own text from the end of a
  long chain, so its reason names both. In a chain, the next refresh goes on.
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

## Links that an update turns

- **`update` and `add` have `links` in their plan, as `upgrade` has.** From line `0.5`, `[[Name.md]]` is a link by file name (`NL-18`), and the line of the type of a note decides how its links are read (`FND-96`). An update to a system of line `0.5` raises the types that
  it takes, so the links turn at that moment, and an `upgrade` after it finds nothing. Now the command that raises the type lists them.
- **An update lists such a link, and does not stop for it,** as an upgrade does. The answer says which note, which link, and both files, so a person can write the path first. What stopped an update before still stops it, and
  then the list is there too: a stored link of a type whose fields change (`ER-10`), and an expansion that shows another note (`RHT-164`), now with what to write in its marker.
- **The order is free.** Each link turns once, and it is in the plan of the command that turns it: a link in a note of a type that the update raises in one of the two, and a link in a note without a type in the upgrade. The warning `FND-7` says
  so. It still asks for the upgrade first when an open point comes from the difference.
- **The comparison comes before the notes move.** A move keeps what a link reaches in the line that the type has then, so the plan of the moves alone would hide the turn. `path` and `before` are places before the update, and `after` is the place after it. A field that the
  release renames has its old name in the list.
- **Each other link that turns is in the list too,** such as one that reaches a file only now. A link that the move of its note or of its target only writes in another way is not.
- **`add` still stops for a link of a note that turns** (`ER-10`). `links` has these, and what that check lets through: the default value of a field, the marker of an expansion, and a link that reached nothing before.

## Limits

- After a recovery that stopped too, with lost marks and a new file of a person at the old place, `now` can be the last place of a file instead of the place in between. Then `taken` is set, so nothing goes back yet, and the next look has the right place.
- `links` has the links of the notes and the default values that their types give them, and not those of templates, canvases, and bases, as in an upgrade.
- An update that changes a view or a dataset stops with `ME-30` when a note has an expansion, before it compares the links, so `links` is empty then.

## Verification

- `tests/plan-refresh.test.ts`: each scope, each mode, a list that reads another list, the reasons in `notEvaluated`, the lines and the time that stay, and the writes in a folder and in a vault. `tests/mcp-plans.test.ts` has the operation of the MCP server.
- `tests/interrupted-files.test.ts`: each kind of entry, a circle of names, a folder, a mark without its move, and a sweep over the stops of three writes with lost marks and with what a person did to each file since then.
- `tests/vault-fixture.ts`: each recovery in the tests of the vault writer compares the files before and after it with the list, also in 3,000 random changes with random stops.
- `tests/redirected-links.test.ts`: both orders of `update` and `upgrade`, a move in the same update, a file beside its note, a field with another name, a plan that stops, and `add`. The action management system from 0.4.0 to 0.5.0, with a task whose parent is `[[Kickoff.md]]`, gives this link once in each order.
