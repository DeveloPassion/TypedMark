# Links in Markdown tables

Status: 2026-12-30. Extends the [rename decision](051-note-folder-moves.md) and the [body-link decision](004-body-link-source-spans.md).

In a Markdown table, `|` ends a cell. So a person, and Obsidian, write a link with a display text there as `[[Hub\|x]]`.
This tool took the first `|` as the separator and read the target as `Hub\`. The link reached nothing, so a rename left it as it was and did not say so (`ER-11`).
When another note got the old name, the link opened the wrong note.

## Decision

- **A `\` directly before the first `|` belongs to the separator.** `[[Hub\|x]]` has the target `Hub` and the display text `x`. It is the same with a heading, a block, and an embed with a size.
- **It is so in each place, and not only in a table.** Obsidian does the same in a paragraph and in a frontmatter value, and `NL-8` asks for one way to read a link. One function reads all links: in bodies, fields,
  expansions, items, canvases, and bases.
- **Only one `\` goes, and only before the first `|`.** Each other one stays a part of the target or of the display text.
- **Spaces around the target do not count.** Obsidian opens `Hub` for `[[Hub |x]]` and `[[ Hub ]]` too, and a rename missed these links in the same way. The spaces stay in the text.
- **Both are so for each line of the specification.** Edition 0.5.0 says it in `NL-10` and `NL-43`. The text of the earlier lines does not speak of `\|` or of these spaces. To read it by the letter loses links without a word, and nobody writes `Hub\` or a space
  at the end of a name on purpose. So an older line gets no other reading.
- **`[[Hub.md]]` is a link to the note `Hub` from line 0.5** ([092](092-edition-0.5.0.md)). Before, the name of a note is only the one without `.md` (`NL-18`), so the link reaches nothing and may not be rewritten (`ER-11`). Obsidian opens the note `Hub.md` for it. When a change makes such
  a link open another file or none, `notRewritten` has the note, canvas, or base with the link. When no line before 0.5 is read any more, `opened` in `src/edits.ts` and its three calls go away.
- **`notRewritten` also has a canvas or a base with a link that opens another file, because a moved file took the name.** Before, it had only those with a link to the file that moves.
- **A rewritten link keeps its separator.** A rename changes the target only (`ER-8`), so `\|` stays `\|` and `|` stays `|`.
- **The tool writes no new link with `|`.** A new link has no display text, and `%7C` stands for a `|` in the path of a Markdown link. So there is nothing to escape in a cell.

## Cost

- Before edition 0.5.0, the specification does not name `\|`. `NL-10` says there that the display text comes after `|`, and by its letter the target is `Hub\`. A collection on Linux can have a note with that name. `[[Hub\|x]]` does not reach it any more,
  as in Obsidian. `[[Hub\]]` does.
- A link that reached nothing until now can reach a note, and then its field or its relationship can have a finding.

## Limits

- An expansion writes the value of a field as it is (`RHT-114`). A value `[[Hub|x]]` in a row of a table breaks the cell there. The value has to be `[[Hub\|x]]`.

## Verification

- `tests/links-in-tables.test.ts`: rename, move of a folder, re-typing, and repair, two notes with one name, there and back with equal bytes, the links of a note, and canvases.
- `tests/names-with-md.test.ts`: the named files for `[[Name.md]]` in a text, a field, a table, and a canvas, for a rename, a move, and a new type.
- The way of Obsidian was read in the code of its version 1.16.2, and its function for the inner text of a link was run with these forms.
- The golden vectors have equal results.
