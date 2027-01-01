# Options and rare inputs

Status: 2026-12-28. Implements [#109](https://github.com/DeveloPassion/TypedMark/issues/109).

## Decision

- **A command takes only the options that it has.** The table in `src/cli-options.ts` has one
  line of syntax for each command. The usage text, the check of the arguments, and the reason
  for a wrong call all come from that line, so they cannot disagree. A command that reads an
  option without a place in its line is a defect, and ends with a stack.
- **A wrong argument ends with `2` and one line.** This is so for an unknown option, an option of
  another command, an option with one value that is given twice, a value that the option does not
  know, and an argument too much. The line names the command and the argument. It also has the
  option that is near, `--summary` for `--sumary`, or else what the command takes. Before, a write
  with `--onlynote` moved the complete folder, and nothing said that the option did not count.
- **An option can be repeated only when its syntax says so.** `--set` and `--source` can. A second
  `--schemas` was ignored. A second `--write` changes nothing, so it is accepted.
- **The value of an option is the next argument.** Since the [decision about `delete` and `capture`](096-delete-and-capture.md), it can also follow a `=`. `--set=status=done` was ignored. It is refused
  now, with the correct form. A second form would need its own rules for a value with a `=`.
  A value can start with one dash, and `--name -5` stays a name. It cannot start with two, because it
  would look like an option. The refusal says so, and gives `./--x.md` when the value is a path.
- **A path that starts with two dashes comes after a separate `--`.** Without that sign, a typing
  error in an option and such a path look the same, and a wrong guess can write. `./--x.md` works
  too, because a path is normalized. The reason for a refused option names the first form when the
  argument looks like a path. All options go before the `--`, and the reason for one behind it says so.
- **A recovery is a form of its own.** `update <collection> --recover` makes no plan, so it takes
  only `--schemas` with it, and does not need that.
- **A value that holds itself keeps its text.** `o: &r {self: *r}` is legal YAML. `edit` and
  `rename` do not write that value, so its text stays, byte for byte, and the proof that nothing
  else changed knows such values, also in `!!set` and `!!omap`. A plan stops when the value itself would have to be written:
  for a link in it that must change (`ER-10`), for the other side of a link (`ER-1`), and for a
  `retype` of that note, which writes its frontmatter again (`RT-3`). A value or a template that
  is given and holds itself is refused, and `create` asks for a value when a default does (`ER-28`). An answer in JSON or in a table shows
  `(this value holds itself)` at the place where it starts again.
- **A plan names a `typedmark.md` that cannot be used.** `create`, `edit`, `rename`, and `retype`
  said that the note or the type is missing, or did not name the file. They now have the same reason
  as `describe`, and still as a plan with `unresolved`. The rule is the one of the reason, and in
  `create` it stays `ER-34`.
- **The nesting of a text has a limit.** 500 quotes and list items in a body, 100 mappings and
  lists in YAML, and 100 objects and lists in JSON. `src/nesting.ts` checks this before a parser
  that calls itself for each level. A `RangeError` is not caught, because it can also be a defect.
  - For a body, the block parser of `commonmark` counts, which has no such problem and knows code.
    The parser of `marked` had the stack, in the search for the markers of regions. The two do not
    agree on each text, such as a list after a link definition. So `marked` counts its own levels
    too, in a body with a marker, and stops at the same limit.
  - A body that is too deep, of a note or of a template, stops the commands that read all notes, with
    its path. `upgrade` stops only when it has something to change, or reads the markers of that body. A
    finding is not enough: a rename would leave a link in that body behind, and say nothing.
  - Frontmatter that is too deep is a finding (`MN-118`), as for each other YAML that cannot be
    read. The links in the body of that note still follow a rename.
  - The descriptor of a region that is too deep is a finding, and a file for `--query` is refused.
- **The limit of a body is higher, because its refusal costs more.** A body that is too deep stops
  the commands for the complete collection, and a line of 120 `>` as a decoration is a plausible
  note. So a refusal has to be much rarer than a slow answer. 500 levels are far from the end of the
  stack, and only a body with many such lines is slow: 100 lines of 500 list items add 0.3 seconds to
  `validate`, and 1.7 with a marker. Quotes are much faster.
- **The limit of YAML and JSON is 100.** It gives only a finding for one note, or refuses one file or
  value. 500 times `? ` in YAML took 9 seconds, and 100 times less than 0.1.
- **A search for markers reads only the blocks, and only when the text has a marker.** It also read
  the emphasis and the links before: 30 KB of `*a_` took 5 seconds. A line with many `[` was read
  again from each one, and is now read once.

## What changed for a caller

- A call with an option that did nothing worked, and ends with `2` now. No command line in the
  README, in the CI, or in the marketplace has such an option.
- `rename <collection> --x.md x.md` needs the separate `--`, or `./--x.md`.
- An option after the separate `--` counted, as in `edit <collection> a.md --set t=x -- --write`. It
  is an argument too much there, and the call ends with `2`.
- `update --recover --write` is refused. `--recover` always writes.
- `create` with a `typedmark.md` that cannot be used has another message. Its rule stays `ER-34`.
- `edit`, `rename`, and `retype` have that one reason, and not `ER-7` or `RT-1` for a missing
  note.

## Limits

- An answer shows only that a value holds itself, and not to which level it goes back.
- `[a](` many thousands of times in one paragraph is still slow: 40 KB takes about 0.6 seconds, and
  160 KB about 8. The time goes into the link pattern of `marked`, and not into the nesting.
- The limits are the same for each collection. No option changes them.
