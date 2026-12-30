# Note re-typing

Status: implementation of the maintainer's decision on specification #130,
2026-10-23.

## Decision

Converting a note between existing types must not lose information. The
specification's optional Note Re-typing contract (RT-1..RT-20) carries
compatible values over unchanged under the shared field conversions and keeps
everything else in a `typedmark-preserved` fenced block at the end of the body:
a YAML list of entries recording the source type, preserved field values and
removed H2 sections. The maintainer chose this block over a visible H2 section
(which conflicts with strict headings and would activate links) and over a
sidecar file, and chose semantic losslessness: values keep their parsed types
and content stays recoverable. The formatting of what goes into the block may change.

The rest of the note keeps its bytes (2026-12-30, for the [plugin](086-obsidian-plugin.md)). Before, the whole
frontmatter was written again, which lost comments, quotes, anchors, CRLF, and the mark at the start of the file.

- **Only the lines of a field that goes, that comes, or that gets another value change,** as `edit` does it (`ER-1` to `ER-5`).
  A field with a new name keeps its value and its place. A new field goes to its place in the order of the type (`ER-3`).
- **In the body, only sections and the block go or come.** Empty lines above a section that leaves the end of the body go
  with it. No empty line is added below the frontmatter. New text gets the line end of the opening line.
- **A field that uses an anchor of such lines gets its value written out.** `edit` stops there, because it can name another way.
  A re-typing has no other way.
- **Two fields that would become one stop the plan** (`RT-2`). Before, the first value was lost without a word. A null gives way, and goes to the block.
- **`RT-3` refuses a number with too many digits, or a value that holds itself, only when that value must be written again.**
- **A frontmatter in braces, or an indented one, is refused with `ER-1`,** as `edit` does. Before, it was written in the usual form.
- **The comments above a field and in it go away with the field** (`ER-4`). The block has data, and no comments.

## Interface

`planRetype(collection, schemas, note, type, { map, values })` returns what
carries over, what is preserved or restored, added tags and headings, the target
path, and unresolved requirements. It validates the result on a staged copy of
the collection and only then exposes the content. `applyRetype` writes it with
one rename. The CLI `retype` command prints the plan and writes only with
`--write`.

Limits of this reference writer: it never rewrites links. It moves a note only
when the basename stays the same and no other note links to it by path, which
keeps name-based links resolving; any other move is reported as unresolved
(RT-9, RT-12 allow aborting). Values supplied with `--set` are not invented by
the tool.

## Verification

Eight focused tests cover carrying and preserving, the round trip back to the
source type, appending to an existing block, unresolved requirements, folder
moves and refused path-linked moves, explicit field maps, fence length, and
refused operations. `tests/retype-text.test.ts` compares each byte of the note, with LF, with CRLF, and with a byte-order
mark: comments, quotes, anchors, new names, and the lines of the body. A program made random notes and compared about 3,600 re-typings with
those of `0.21.0`: the values, the headings, the text, and the block were the same, except where two fields became one. One golden vector shows a block's headings and links stay
inert under strict heading rules and a zero relationship maximum.

Sources: [Note Re-typing](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/note-retyping.md),
[Field Compatibility and Conversion](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/field-conversions.md),
and [CommonMark fenced code blocks](https://spec.commonmark.org/0.31.2/#fenced-code-blocks).
