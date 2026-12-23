# Cite the schema contract for shape errors

Status: 2026-12-23.

## Decision

A note-type schema that fails the published JSON Schema was reported under
`NTS-4`, the rule that the `note_type` equals the file name. The message named
the real problem, for example a list where `allowed_note_types` needs a
mapping, but the rule sent the author to the wrong place.

Shape errors now cite `NTS-23`, the rule that a schema satisfies the Schema File
Contract. `NTS-4` remains for a `note_type` that differs from the file name, and
`NTS-170` for errors in `mandatory_tags` only. The finding's code, severity,
path, and message do not change.

## Verification

`tests/schema-shape-rule.test.ts` covers a relationship block of the wrong shape
and a mismatched name. No vector was added, so the corpus counts do not change.
