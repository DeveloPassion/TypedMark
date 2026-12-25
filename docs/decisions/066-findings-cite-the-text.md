# Findings cite the rule and the field of the text

Status: implements #63, #64, #65 and #66, 2026-12-25. Completes the
[rule coverage decision](065-rule-coverage.md).

## Decision

The golden vectors of decision 065 showed where the validator and the text did not agree.
The text decides. Each correction has a vector in the specification.

**Values.** A finding names the rule for its type. Tags have a rule for each error
(`FDR-21` to `FDR-24`, `FDR-26`, `FDR-209`). Bounds of texts and links, of lists and tags,
and of other values are three pairs of rules. A list item outside its values is `FDR-200`,
and a local time that the clock skips or repeats is `FDR-283`.

**Children of objects.** Each declared child is judged as a field of its own (`MN-94`).
The field of the finding is `parent.child`, without list positions (`CR-38`). An absent
child is `missing_declared_field`, and a null one is `missing_required_field`. A field and
each of its children have at most one finding for one note, also when several list items
break it. The constraints of the object itself are judged when its children conform.

**Artifacts.** A note count and a template path that repeats a directory are reported on
the schema of the note type (`CR-33`), also when the type inherits them. A template path of
a scaffold note is reported on `typedmark.md` (`SCE-16`). A collection without a schema is
an error when it requires no extension (`FND-76`, `CR-19`). One that requires an extension
can hold reusable parts only. A query over a collection without a type still works, and
`add` can bring its first type.

**Links that cannot be followed.** In a query, a note that links to a type of an
unimplemented line is left out, and the other notes stay (`CM-619`). A relationship source
ignores a link that resolves to nothing, because that link gives no relationship
(`RHT-34`), and a link to a type that the note does not declare (`RHT-27`). It stays unknown
in two cases: a possible target has a type whose schema cannot be resolved, or, inbound, the
collection has a note of such a type. `target_note_types` narrows both.

**Newer queries.** A dataset, view, or expansion that holds a query of a version that this
tool does not implement makes the evaluation incomplete, next to the finding on the
versions (`CR-102`). A query contract that is not supported is `EXT-19`; `QRY-2` is for a
version that is absent or not exact.

## Effects

Reports change for the same collection, so the tooling gets a new minor version. A tool
that filters by rule or field, or that expects the path `.` for a count, must follow.
`validation_defaults` for `missing_declared_field` and `missing_required_field` now also
applies to children of objects.

## Limits

- Some rules wait for an answer in the text (DeveloPassion/TypedMarkSpecification#216) and
  have no vector: `FDR-22` and `FDR-24` beside `FDR-23`, `RHT-163` for a type with an invalid
  schema, `RHT-185` and `RHT-190`.
- No vector can show `FND-76`, because the fixture gate asks for a schema in each vector.

## Verification

Thirteen new vectors, two more query cases, and one corrected vector, written from the
text. `tests/finding-rules.test.ts` covers the choices around them.
