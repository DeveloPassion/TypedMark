# Commands that read

Status: 2026-12-27. Implements [#96](https://github.com/DeveloPassion/TypedMark/issues/96)
and prepares the server of [#92](https://github.com/DeveloPassion/TypedMark/issues/92).

## Decision

- **An answer is a function of the model.** `describeCollection`, `readNote`, `noteFindings`,
  and `summarizeFindings` in `src/read.ts` return plain data and print nothing. They take
  the folders, or a model that `validatedModel` gave before, so a server can answer several
  questions from one read. They have no resolver, link parser, or check of their own. The
  model now also holds its views and its translations.
- **A name is looked up like a wikilink.** `<note>` is a path, or else an id, or else a file
  name, or else an alias: the order of `NL-18`. Several notes with the name are an error with
  their paths (`NL-19`). A path is compared as it is written, in NFC or NFD, with case.
- **`read` shows what the file says, and apart from it what counts.** `stored` is the
  frontmatter. `effective` has only the values that `stored` does not show: defaults, and a
  title that comes from the name. A field without any value is in neither one.
- **A link that reaches nothing says why.** `links_out` has each link of the frontmatter and
  the body. `links_in` has each note once for each field, and once for its body. A link from
  a note to itself counts.
- **A part never looks like the complete report.** `validate --note` and `--summary` still
  check the complete collection. Its `valid` and `evaluation` are under `collection`, and not
  at the top. With `--note`, the exit code follows the errors of that note. It is also `1`
  when the type of the note cannot be used, because nothing checked the note then.
- **A reason in the input is one line of JSON.** A missing folder, a folder without
  `typedmark.md`, a wrong `--schemas`, a file that cannot be read, and an unknown note, type,
  or view end with exit code `1` in every command. `reasonOf` in `src/errors.ts` knows these
  errors by their class, or by the system call that failed. Each other error is a defect of
  this tool, and keeps its stack. Wrong arguments still end with `2`.
- **What had a format keeps it.** `validate` on a folder without `typedmark.md` still prints a
  report with `CM-1`. `compose` still prints `unresolved` on stderr. `create`, `edit`,
  `rename`, and `retype` still print a plan with `unresolved` for an unknown note or type.

## What changed for a caller

- `effective-schema` with an unknown type ended with exit code `2` and a plain text. It now
  ends with `1` and JSON.
- `suggest-types` on a missing folder answered with empty lists, and `upgrade` accepted a wrong
  `--schemas`. Both are errors now.
- `validate --mode` and `run-vector --edition` with an unknown value end with `2`.

## Limits

- Each command reads and checks the complete collection, so `describe` takes as long as
  `validate`, and `read` a little longer. Only a caller that keeps the model saves that time.
- JSON has no integer above 2^53 for every reader, so such an integer is text in the answer. A
  default of a schema above 2^53 is still rounded.
- A link that a default value gives is not in `links_out`. A field value that is not a link by
  its syntax is only in the findings.
- A read during a write of another process sees the files as they are at that moment.
