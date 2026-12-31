# Edition 0.5.0 of the specification

Status: 2026-12-30. Extends the [line 0.2 decision](071-line-0.2.md) and the [edits decision](040-edits-and-renames.md). The tick of an item is step 8 of the [plugin decision](086-obsidian-plugin.md).

The edition lets a writer do four things that the format forbade or left open. This record says how the engine does them.

## Decision

- **The writer cases of the golden vectors run here.** `src/writer-vectors.ts` does each operation of a `write-cases.json` on its own copy, with the same planners and writers as the commands, and compares every file. An expected refusal needs
  a reason and no written file, and the rule in it can be another one. An edition without such cases runs as before.
- **`[[Name.md]]` is a link by file name, from line 0.5 only.** The type of the note with the link says the line, and `typedmark.md` does so for a note without a type (`FND-96`). The name comes before the file name, and the file name before the alias (`NL-18`). A
  resolution says when it is one, because only then a rewritten link keeps `.md` (`ER-8`). A link by the name `x.md` of the note `x.md.md` gets no extension, in each line.
- **A rewritten path gets `.md` when it does not reach the note without it, in each line** (`ER-8`, `ER-9`). `[[Memos/Agents]]` becomes `[[Memos/AGENTS.md.md]]` when the note gets the title `AGENTS.md`, and a note `x.png` beside a file with that name is another case, because a path looks for the
  file first (`NL-17`). The older text had no answer, so the rename was refused.
- **The link of a `note_field` expansion follows its note, in each line** (`ER-49`). No earlier rule says what a writer does with it, and a link that silently shows the value of another note helps nobody. It goes through the same function as a link in the body, so a link that cannot follow
  stops the write (`ER-10`). `retargeted` in the plans had these links before, and is gone.
- **In a start marker, only the characters of the target change.** The rest of the JSON keeps its spaces, its order, and its escapes. A hyphen beside another one is written as `\u002d` (`RHT-175`). The marker is read again, and the write stops when anything but the link differs (`ER-14`).
- **A link of an expansion that stays is named.** No writer changes a link in `render.item`, or in a line that looks like a start marker and is none, in a list item, behind the box of a task, in a quote, in a cell of a table, or with two hyphens (`RHT-97`, `RHT-175`). When it opens another file after the change, `notRewritten` has the note.
- **An upgrade lists the links that reach another file after it.** `[[Name.md]]` can move from the alias of one note to the file name of another, or mean several files. `links` in the plan has the note, the link, and both files, and for a default value of a schema also the type. The upgrade rewrites none of them, because it changes versions only. When an expansion with such a link
  stops the upgrade, the message has the path to write first.
- **`planItemStatus` changes the status of an item.** It takes the path, the digest, the line, and `status` or `checked`, and gives a plan as an edit does, so `applyEdit`, `changeOf`, and `VaultWriter` take it. The time of the write, the derived values, and the `auto` expansions follow without code of their own.
  The command is `set-item`, and the operation of the MCP server is `setItem`.
- **Another text has its own rule.** A file that is gone, another digest, and a line without an item give the one reason `ITM-22`, which the engine exports as `CHANGED_ITEM`. The caller reads again. A change between the plan and the write stops the write with `ER-14`, as for each plan.
- **An interrupted write and a broken configuration come first.** `planItemStatus` gives the reasons of an edit for them (`ER-14`, `CM-537`, `FND-92`) before it looks at the note. A caller answers `ITM-22` with another reading, so that rule would hide them.
- **A row says when its item is a copy.** `read_only` marks an item in an `auto` or `manual` expansion, which the writer refuses (`RHT-160`). `writable` belongs to the column and cannot say so.
- **An item that has the status already gives a plan without files.** It is no error, and no time changes.
- **A view says what a person may change.** `writable` of a field is `status` or `checked`, so the caller knows which of the two to send. Only rows of items have `line` and `digest`. `read` gives the digest of a note too, for a caller without a view.
- **`writable` on a field of an older view has the rule `CM-413`,** in the code and not in the JSON Schema, because one set of schemas serves all lines.
- **A tree never shows checklist items** (`ITM-18`). From line 0.5 such a view is invalid. In an older line it stays valid, but the engine refuses to present it, because it would show only the first item of each note.
- **A collection keeps the name of its metadata directory** in `update` and `add`, from line 0.5 of its `typedmark.md` (`SCE-198`). Both releases and the other sources are read below their own directories, and compared at the path in the collection. The plan, `--keep`, `--take`, and `--replace` have the paths of
  the collection. A new composition still needs one name (`SCE-58`). An addition or an update stops when it gives a type a folder in that directory, because no note can be there (`CM-548`). A type that has this folder already stops nothing.

## Limits

- A value in an artifact that spells the metadata directory of its system, such as `assets_directory`, is not translated.
- `links` in the plan of an upgrade has the links of the notes and the default values that their types give them, and not those of templates, canvases, and bases. The MCP server has no upgrade.
- No plan writes a canvas or a base, so `notRewritten` still names those with a link to a moved note.

## Measurements

In a collection with 2,000 notes of 1.7 KB, a tick takes as long as an edit of one field: 0.9 to 1.3 s with a warm cache, and 1.9 to 2.9 s without one, on a busy Windows machine.

## Verification

- `tests/writer-vectors.test.ts`: what the comparison of a writer case accepts, and what it does not. `tests/upgrade.test.ts`: the links that an upgrade lists.
- `tests/item-status.test.ts`: the places of an item, each refusal, the answer of a view, a row that is a copy, a change by another program before a write on a disk and in a vault, and the command.
- `tests/present.test.ts`: a tree of items in line 0.4 and in line 0.5, with two items in one note.
- `tests/expansion-refresh.test.ts` and `tests/create.test.ts`: the link of an expansion with a rename, an alias, a creation, each mode, a code block, escapes, and hyphens.
- `tests/names-with-md.test.ts`: the file name in a link, in each line. `tests/update-sources.test.ts`: three names of the metadata directory, with an unchanged and a changed artifact.
- All golden vectors of the edition with their writer cases.
