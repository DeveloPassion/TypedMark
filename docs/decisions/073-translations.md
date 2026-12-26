# Line 0.3 and translations

Status: 2026-12-26. Edition 0.3.0 adds the optional contract `typedmark:translations`
(DeveloPassion/TypedMarkSpecification#222).

## Decision

- Line 0.3 has exactly the rules of line 0.2, so `followsLine02` is true for both. The
  contract works in collections of all three lines. Its JSON Schema comes with the
  schemas of edition 0.3.0. `upgrade` raises lines 0.1 and 0.2 to `0.3.0`, translation
  files included.
- `src/translations.ts` reads the artifacts and finds a text for a language (`TRN-10` to
  `TRN-17`). Validation and display use the same reading, so a file with a finding is
  never used, also when its category is `off`.
- `view --language` changes labels only. `translations` lists the texts without a
  translation and the entries without a text. It is written for people who make a file,
  so it counts every identifier that can stand for an omitted `label` (`TRN-21`), whether
  or not a command of this tool shows it.
- `compose`, `add`, `update`, and `instantiate` treat a translation artifact as a saved
  view, keyed by its file name. A release needs no history operation for one (`TRN-19`).

## Choices in writers

- The version of a translation artifact ties it to no other file. `update` therefore does
  not read it to decide whether the user raised the files of a source.
- When a new release drops the declaration and the collection has a translation file that
  the user wrote or changed, `update` keeps the declaration. Without it, the plan would
  stop with `EXT-16` and no option could settle it.

## Verification

`tests/translations.test.ts`, and the `translations-*` golden vectors of edition 0.3.0.
