# Delete a note, and add text under a heading

Status: 2027-01-01. Extends the [edits decision](040-edits-and-renames.md), the [options decision](079-options-and-rare-inputs.md), the [inverse-link decision](062-inverse-links-on-edit.md), and the [refresh decision](076-create-and-refresh.md).

The specification says since edition 0.4 how a tool deletes a note (`ER-35` to `ER-39`, `ER-48`) and how it adds text under a heading (`ER-40` to `ER-46`). This tool did neither. This record says how it does both now.

## Decision

- **Both are plans of an edit.** `planDeletion` and `planCapture` are in the engine, and give a plan for `applyEdit`, `changeOf`, `diffOf`, and `VaultWriter`. The planner of `edit` does the rest: the time of the write, derived values, the place of each note, and the `auto` expansions. The commands are `delete` and `capture`, and so are
  the operations of the MCP server.
- **A digest is optional in both, and each plan shows it.** `digest` of the plan names the text of the note that the plan read, also when the plan is refused. The caller gives it back, and then a note with another text is refused (`ER-14`). Without it, the plan is made from the note as it is, and the write still stops when a file changes after the plan.
- **A value can follow a `=`.** `--text=---` gives a text that starts with two dashes, which is usual in Markdown. The form works for each option with a value, and replaces the sentence of the options decision that refused it. The next argument still cannot start with two dashes, and the message names the form that works. A path is written `./--x.md`, as before.

### Delete

- **The back-links go, and every other link stays** (`ER-35`, `ER-36`). The link leaves each field with `inverse`, also in a logically deleted note, and also where the other side was missing already. The field keeps its key, with an empty list or null (`ER-25`).
- **The caller accepts the list that it saw.** `left.links` has each link that stays, `leftBehind` the other files in the folder of the note, and `notRewritten` the other files that name it. `left.accept` is a digest of these three lists, of the path, and of the text of the note. The next call gives it back, in `--accept` or `accept`. Another list or another text has another
  digest, so it is refused with `ER-38`, and the answer has the new list. A list that got empty is another list too. For an empty list there is nothing to accept, and `digest` holds the text.
  A plain yes would also accept a link that somebody wrote a moment ago, and nobody can undo a deletion. A list of paths, as `retype --accept` takes it, does not say which links of a note are meant, and is long when many notes name this one.
- **The list says where each link is and what it reaches then.** A link has its note, its field or its line in the file, and `after`: the note that it opens without the deleted one, or null. The links are those of the frontmatter, of the body, of the start marker of a `note_field` expansion (`ER-49`), of frontmatter that cannot be read, and the default value of
  a type, which has the type too.
- **The text of a definition is a place for links** (`NL-34`). `[^1]: [[Note]]` is the definition of a link for CommonMark, which keeps no text of it, and a footnote with a link for Obsidian. Such a link is on the list. The links in code are not. Since the [decision about footnotes](098-footnote-links.md), each operation reads these links.
- **A link that only another program opens is named, and is on no list.** Obsidian ignores the case of letters, opens `[a](Note.md)` from another folder, and finds `[[Name.md]]`. The format resolves none of them (`NL-18`), so `ER-37` does not ask for them, and nobody would learn that they stop. `notRewritten` has the note, without the line. So it is for an alias of a note without a type.
- **A view that asks for the path is named.** A file of the metadata directory is in `notRewritten` for a link to the note and for its path as a value, such as `value: Tasks/A.md`. A relative link of a template counts as one from the folder of its notes.
- **A link that stood for several files is no link to the deleted note** (`NL-19`). It can open the other file after the deletion. `left.nowReach` names it, and nobody has to accept it.
- **The list is made after the refresh.** An `auto` expansion that listed the note gets its new text in the same write, so its old links are on no list (`ER-47`). A link that only a `manual` or `once` expansion shows is on it.
- **The whole collection is judged** (`ER-39`). A new error stops the deletion, except one that says only that a link on the list reaches nothing or another type. So a field that must have a link, a relationship with too few notes, a place that reads the note (`NTS-130`), and a value that must not change stop it.
- **An empty folder goes in a folder, and stays in a vault,** as after a move. A folder with another file always stays. No file but the note is removed.
- **The host removes the file.** The vault writer moves the note into its work folder first, as for each file that goes away, so an interrupted deletion comes back. At the end it calls `remove` of the host for it. The name there is the one in the work folder, so a host that sends files to a trash shows that name, and not the one of the note.
- **Logical deletion is an edit.** `edit --set deleted=true` marks a note, and every link to it stays valid. The help of `delete` and the hint of the server say so.

### Capture

- **Without a heading, the type says where the text goes** (`RHT-303`): under its `capture_h2`. A type without one is refused, and the message asks for a heading. `--heading Log` is an H2, and `--heading "### Log"` has another level.
- **`--add-heading` adds a heading that the type does not name** (`ER-42`), at the end of the body. Without it, such a heading is refused, and so it is always when the type permits no other H2. A heading that the type declares needs no such word (`ER-41`).
- **An item joins the list above it only when Markdown says so** (`ER-43`). The planner reads the body with the text in it: when the text begins a new item of the same list, no empty line goes between them. A list with another sign is another list, and gets one.
- **The text has to stand by itself** (`ER-45`). It is refused when the block above it has no end, such as a code fence or a comment that stays open, when its own last block would go on in the text below, and when it would split a quote or a list whose heading is the next one. An indented text below a list would be a part of its last item, so it is refused too.
- **A heading in a quote or a list item gets no text** (`ER-40`). The first heading that fits counts, and the text would stand outside of its block. Another heading later in the body is not taken instead, because the caller did not ask for the second one. The message has both lines.
- **The body is read again with the text in it.** Every heading, link, region, and marker of the old body has to be there as before, at its place. A definition such as `[a]: note.md` in the text can turn `[a]` somewhere else into a link, so it is refused then. A footnote such as `[^1]: https://example.com` is not one of these, unless the body has that footnote already: programs differ in which of two they show. The note may have no new error, and an old one does not stop the text.
- **A marker needs its other one in the same text.** A start marker alone would take in what somebody adds later. An `auto` expansion in the text must have its current text, because no refresh can reach it before it is in the note.
- **Nothing that can hide a preservation block goes behind it.** The specification calls the block the last fenced code block of the body, and `RT-13` permits one. So text can stand behind it, as `ER-46` forbids only a place inside, but a text with a fenced code block cannot, and neither can a second such block come.
- **The line endings are those of the note** (`ER-44`). Empty lines around the given text are left out. A last line without a line end keeps the file without one.

## Where the text does not decide

The careful reading is built, and each one is easy to change.

1. `ER-37` names links, and a canvas, a base, a template, a view, or an automation has names and no links of a note. They are a part of the list that the caller accepts.
2. `ER-37` does not say whether a default value of a type is a link that reached the note. It counts for each note that does not store the field, and is on the list once for each type.
3. `ER-38` does not say what an accepted list is a yes to. It counts for the list and for the text of the note, and a change of either needs a new one.
4. `ER-40` does not say what a heading in a quote or in a list item is. It counts as the first one, and gets no text.
5. `ER-42` speaks of the type of the note. A type with errors permits no other heading, because nobody knows its headings. A note without a type has no type that forbids one.
6. A note whose type has errors keeps its back-link: its fields are unknown. The link is on the list.
7. `ER-45` does not say whether a text of the old body may become a link. It may not. A footnote is no link.
8. `NL-34` and `FND-94` do not say whether the text of a link definition is a place for links. It is one, for each operation ([098](098-footnote-links.md)).

## Limits

- One deletion takes one note. Two notes that need each other, each with a field that must have a link, cannot go one after the other. `ER-48` would allow both in one operation.
- The list does not see a link in HTML, a definition with a path such as `[r]: ../Tasks/A.md`, a path in the code of a plugin, a query in a marker of a note that asks for the path, an address to the published page, the text of `typedmark.md`, and a file that the collection excludes. A canvas, a base, a file of the metadata directory, a note with the link in `render.item` of an expansion, and a note whose link only another program opens are named without the line.
- `rename` and the other operations do not name a link that only the case of letters keeps from its note. This is as in version 0.25.0.
- A second paragraph of a footnote with four spaces is code for CommonMark, and a text for Obsidian. Its links are on no list (`NL-35`).
- `#^block` and a heading behind a link are not checked, as in the rest of the tool.
- `capture` knows Markdown and the markers of the format. It does not know a comment of Obsidian between `%%` nor a formula between `$$`, so a text can go into one that has no end.
- When another program holds the deleted file and lets others delete it, as a sync program does, the deletion is written and the work folder stays. The next write then asks for `update --recover`, which only cleans up. `rename` does the same since before.
- An assistant can take `left.accept` and give it back in one call, and then no person saw the list. The description of the operation asks to show it first. An answer with thousands of links can be over the limit of the server, and the error says to return less.

## Measurements

The median of 7 plans in milliseconds, in memory, with 2,000 notes of about 1.5 KB that link to each other, on Windows 11 with Bun 1.4.2. Other programs used about half of the processor, and single runs were up to 30% away from it.

| Plan | Time |
| --- | --- |
| `edit` of one field | 484 |
| `edit` of a link with an inverse field | 585 |
| `capture` | 410 |
| `delete`, refused, with its list | 537 |
| `delete`, accepted | 595 |

## Verification

- `tests/deletion.test.ts` and `tests/capture.test.ts`: each rule with the case that is refused and the one beside it that works.
- `tests/deletion-random.test.ts`: random collections whose notes share names and link to each other in every form. After each deletion, another part of the tool compares what each link reaches, and the list is exactly the difference.
- `tests/capture-random.test.ts`: random bodies, also with blocks that have no end. Without the added part, the body is the old one byte for byte, and its headings, links, regions, and checklist items are read as before.
- `tests/delete-and-capture.test.ts`: both write into a folder and into a vault that stop at each step, and the commands.
- On copies of 2,000 real notes, in eight groups of 250 that link to each other, with two types and made-up relationships: 480 deletions with 2,007 links on their lists and 298 back-links, and 1,440 added texts, of which 4 were refused because they would split a list. Every list was the difference between what each link reached before and after, no other note changed a byte, and no other error came.
  96 more changes were written to a disk.
- On other copies, in ten groups of 250 to 300 notes, a reader of links that shares no code with the tool looked for each link to the deleted note, also in other letters and by an alias: 400 deletions with 5,156 links on their lists. Each link that it found is on the list, goes as a back-link, or is in a note that `notRewritten` names.
- The planners of `edit`, `rename`, `retype`, `repair`, `create`, `refresh`, and `set-item` give the same plans, bytes, and diffs as version 0.25.0: 1,890 requests, of which 1,161 write, on groups of real notes and on random collections.
- No golden vector of a writer has a deletion or an added text, so these rules have no shared examples yet.

Sources: [Deleting a Note](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md#deleting-a-note), [Adding Text under a Heading](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md#adding-text-under-a-heading).
