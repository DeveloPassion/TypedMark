# Protect the other notes when a note gets a new type

Status: implements #60, 2026-12-25. Extends the
[re-typing decision](024-note-retyping.md) and the
[re-typing renames decision](042-retype-renames.md).

## Decision

A field with `targets` reads a name among the notes of the types that it admits
(`FDR-163`). A new type can thus change what the links of other notes mean, also when
the note keeps its path. `retype` looked at the re-typed note only. It now treats the
other notes in two ways.

1. Links that can keep their note do so. When the new type makes a name ambiguous, or
   sends it to another note, the link gets a name or a path that still reaches the same
   note (`ER-10`). The planner reads the links of the other notes in the collection as it
   was before the new type, so it also finds the notes that are stored beside a note.
2. What stays worse is listed under `affected`, with the path that the note has now:
   - an error that validation did not report before. It stops the plan;
   - a link that reaches the re-typed note in a field that does not admit the new type.
     It stops the plan too. A name in such a field resolves to nothing, and the other
     note still conforms (`FDR-162`), so validation alone does not show the loss;
   - a new warning, such as `inverse_mismatch` (`RHT-299`). It does not stop the plan.

The answer is to change the other note first, or to accept its path with
`--accept <note>`. Each note is accepted by its own path. Nothing can accept an error on
the re-typed note itself (`RT-11`). An accepted link stays as it is written, so it works
again when the note gets its old type back.

## Interface

`RetypePlan` gains `affected`, and `RetypeOptions` gains `accept`. `EditRequest` gains
`before`, the collection model that the links of the other notes are read in. A plan that
can be applied always has `edit`, because a retype without a new path can write other
notes too.

## Limits

- Findings are compared by note, rule, and field, not by message. When a retype corrects
  one finding of a field and adds another one of the same rule, nothing is reported.
- A severity that `validation_defaults` lowers does not stop the plan.
- The validation runs a second time, on the original collection, only when the staged
  collection has findings on other notes.

## Verification

`tests/retype-other-notes.test.ts` covers the rewritten links, with and without a new
path, a note stored beside another one, both ways in which a link is lost, the accepted
paths, findings from before, and the warning. No golden vectors: writer behavior is
outside the vector contract, as in [decision 040](040-edits-and-renames.md).

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Field Definition Reference](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/field-definition-reference.md).
