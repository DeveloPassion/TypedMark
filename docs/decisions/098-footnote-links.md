# Links in footnotes

Status: 2027-01-01. Extends the [body-link decision](004-body-link-source-spans.md). It replaces what the [deletion decision](096-delete-and-capture.md) said about the text of a definition.

A line such as `[^1]: [[Note]]` or `[^1]: [a](Note.md)` is a footnote for Obsidian, which opens the link. For CommonMark it is the definition of a link, and the parser keeps no text of it. So the reader of links never saw these links.
A rename left them as they were and did not say so, and a deletion needed a search of its own. A footnote with more words, such as `[^1]: See [[Note]]`, was read.

## Decision

- **The text behind the colon of a definition is text of the body** (`NL-34`). A link counts wherever it is in the body, except in the regions of `NL-35`, and a definition is none of them. The reader takes the text that CommonMark takes away, with the place of each character, and reads it as it reads a paragraph.
- **It is so for each line of the specification.** `NL-34` and `NL-35` have the same words in each edition since 0.1.0, and the list of `NL-35` is complete: code blocks and code spans. `FND-94` says which lines are a definition, and not that a definition has no links.
  Two golden vectors of each edition read links where CommonMark has none: `body-links-html-context-invalid` has `[reference]: [[../../Outside]]` in an HTML comment, and `html-body-links-invalid` has a Markdown link in an HTML block. So this corrects the tool, and the rules stay as they are.
- **It is so in each place where a definition can be:** in a quote, in a list, on the line below the label, and in the title. The text of one definition is read alone, so a code span does not go on in the next one.
- **Every operation has these links.** The reader of links in a body has them, and the deletion has no search of its own any more. `rename`, a move of a note or a folder, `retype`, `repair`, and `update` rewrite the target and keep the rest of the line. `validate`, the relationships, the links of an item, the links of a note, the list of a deletion, and
  the names in `notRewritten` follow.
- **The label does not matter.** `[r]: [[Note]]` is read as `[^1]: [[Note]]` is. The text of the specification does not know a footnote, and the list of a deletion had both already.
- **A definition with a path is no note link.** `[r]: ../Note.md` stays as it is, also when the note moves. `NL-1` and `NL-3` name the forms: a wikilink, and a Markdown link with its text and its target in one place. A tool that rewrote this line would change text that `ER-5` keeps.
- **Code has no links, also in a footnote** (`NL-35`). `` [^1]: `[[Note]]` `` has none.
- **A second paragraph of a footnote with four spaces is code.** Obsidian reads it as text and opens its links. `NL-35` leaves out the indented code blocks "as defined by CommonMark", and for CommonMark this is one, so the reader does not take its links. With fewer spaces, or below a list item, it is a paragraph, and its links were always read.
  To read it as text needs another sentence in the specification first.

## Cost

A collection that was valid can have a new finding, for a link in the text of a definition:

- `invalid_note_link`: the name means several files (`NL-19`), the path leaves the collection (`NL-16`), or the address of a Markdown link is wrong (`NL-6`, `NL-11`).
- A relationship of the type `related_to` counts links of the body (`RHT-7`, `NL-39`). A footnote can now be the one that is too many (`RHT-31`), or the one that was missing.
- `expansion_drift` (`RHT-164`): an expansion with a query shows other rows or values, because a relationship or the links of an item count the footnote. `refresh` writes the current text.

A note with such a wrong link is left out of the rows of a query, as with each other wrong link in its body. So is a note whose footnote links to a note of a type that cannot be read (`CM-308`); the report has no finding for that link.
`update` refuses a collection that does not conform (`SCE-119`), so a wrong link in a footnote has to be corrected first.

A link in a body that reaches nothing is no finding, in a footnote as in each other text.

## Limits

- `rename` and `delete` do not name a definition with a path, nor a link in a second paragraph that is code.

## Measurements

The median of three processes in milliseconds, each with the median of five runs, in memory, with copies of 2,000 real notes, on Windows 11 with Bun 1.4.2. Other programs used the machine too.

| Work | 0.26.0 | With the links of definitions |
| --- | --- | --- |
| The links of all bodies | 953 (915 to 1,037) | 996 (770 to 1,150) |
| The whole collection | 5,006 (4,142 to 5,973) | 5,138 (3,905 to 5,244) |

A paragraph with thousands of definitions, each with a link, takes about twice as long as before: 5,000 in one paragraph took 1.4 seconds, and 0.6 before. The parser of CommonMark is slow there itself.

## Verification

- `tests/footnote-links.test.ts`: each form and each place, with the three line ends; code, paths, and addresses; a rename there and back, a move, a change of type, an update, the findings, an item, a marker, and an added text.
- The old and the new reader on 905,755 random bodies: each old link is there as before, and each new one is behind the colon of a definition. On 313,248 of them, the links were also those of the same text with another character for the colon, but for 4 bodies with a line `===`, which is a heading then.
- The old and the new reader on 30,973 real notes with 292,305 links: no difference, because none of them has such a footnote.
- The plans of `edit`, `rename`, `retype`, `repair`, `create`, `refresh`, `set-item`, `delete`, and `capture`, and the reports, on random collections and on copies of real notes. Without added footnotes, 4,416 requests are equal to version 0.26.0. With added ones, 4,560 requests are equal to what version 0.26.0 plans when the colon is another character, so that it reads
  the line as a text. They rewrote 1,374 lines of footnotes, and the lists of the deletions had 645 of these links.
- The golden vectors are unchanged, and have equal results.

Sources: [Body Link Extraction](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/note-links.md#body-link-extraction), [Link reference definitions](https://spec.commonmark.org/0.31.2/#link-reference-definitions).
