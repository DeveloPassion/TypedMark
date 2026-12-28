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
  when the type of the note cannot be used, because nothing checked the note then, and when the
  evaluation of the collection is incomplete, as in plain `validate`. `problem` then names what
  the tool did not evaluate. The tool cannot tell whether that concerns the note, and says so.
- **Both notes with one value have the finding.** The report names a value that must be unique
  only on the later note. `noteFindings` and `readNote` give the finding to the first one too,
  with the path of each other note. The report of `validate` stays as it is.
- **A reason in the input is one line of JSON.** A missing folder, a folder without
  `typedmark.md`, a wrong `--schemas`, a file that cannot be read, and an unknown note, type,
  or view end with exit code `1` in every command. `reasonOf` in `src/errors.ts` knows these
  errors by their class, or by the system call that failed. Each other error is a defect of
  this tool, and keeps its stack. A place that gives an error another form, such as `ER-14` for
  a write, uses `messageOf`, which throws a defect again. A defect in the middle of a write still
  puts the old files back first, and one in the middle of a recovery lets the other files go back. Wrong arguments still end with `2`, and so does an option in the
  place of a note, a type, or a view.
- **A number that JSON would change is text.** `stored` and `effective` have the characters of
  the file for a decimal that loses digits and for `1e400`, the digits of an integer that loses
  some, and a word for `.inf` and `.nan`. `numbers_as_text` lists those fields, because such a
  text looks the same as a text of the file. A value that holds itself ends with a text that says so.
- **`--set` does not guess.** The type of the field decides how a text is read (#107). When the
  type is not known, because the schema has a problem or does not declare the field, a text is
  taken only when it is the same value as a text and as YAML: a plain word, a text in quotes,
  `null`, or nothing. For each other one, the plan has the reason and the quoted form. A text
  that is no YAML ends with `2`, as for each other field. `create` first refuses a field that
  the type does not declare (`MN-111`), because quotes do not help there. `edit` first reads the
  values that decide the type, and then each value once, with the fields of the type that the
  note gets.
- **What had a format keeps it.** `validate` on a folder without `typedmark.md` still prints a
  report with `CM-1`. `compose` still prints `unresolved` on stderr. `create`, `edit`,
  `rename`, and `retype` still print a plan with `unresolved` for an unknown note or type.

## What changed for a caller

- `effective-schema` with an unknown type ended with exit code `2` and a plain text. It now
  ends with `1` and JSON.
- `suggest-types` on a missing folder answered with empty lists, and `upgrade` accepted a wrong
  `--schemas`. Both are errors now.
- `edit` and `retype` took a number or a list for a field that the type does not declare. They
  refuse it now, because the same characters can be a text.
- `validate --mode` and `run-vector --edition` with an unknown value end with `2`.

## Limits

- Each command reads and checks the complete collection, so `describe` takes as long as
  `validate`, and `read` a little longer. Only a caller that keeps the model saves that time.
- A decimal default of a schema with more digits than a number keeps is still rounded.
- `--set` cannot give a number, a list, or a boolean to a field without a known type. It has to be
  written in the file.
- `edit` failed on a note with a value that holds itself. It works since
  [079](079-options-and-rare-inputs.md).
- A link that a default value gives is not in `links_out`. A field value that is not a link by
  its syntax is only in the findings.
- A read during a write of another process sees the files as they are at that moment.
