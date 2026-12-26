# One finding for a defect

Status: follows edition 0.1.2 of the specification, 2026-12-26. Extends the
[findings decision](066-findings-cite-the-text.md) and the
[rule coverage decision](065-rule-coverage.md).

The specification left open which rule a report cites in some cases
(TypedMarkSpecification#216). Edition 0.1.2 answers them, and most answers are what the
validator did already. These results change:

- **Loops of `extends`.** A type whose chain returns to it is `NTS-37`, also when a
  concrete type is in the loop. Before, a concrete parent gave `NTS-36` (`CR-115`).
- **Nested template regions.** One finding for each nested start marker, for the nested
  identifier (`RHT-190`). Before, the region around it had one too. No region of the nest
  gets a drift state.

- **Marker lines.** A line is a marker when it starts with the marker text, also when the
  rest is malformed (`RHT-97`, `RHT-183`). Marker text later in a line, such as an example
  in a sentence, gives no finding any more.
- **Note-link values that are no string** are `FDR-19` only, without `NL-7` beside it.
- **Sources that depend on an invalid schema** are `RHT-163` in each case. Some cited
  `CM-308`, a rule for queries.

Two files with one path in two Unicode forms stay a notice outside the report
([decision 068](068-safe-writes.md)). A finding would make a collection invalid that
conforms to 0.1, so the rule waits for 0.2.0 (TypedMarkSpecification#218).

## Verification

The golden vectors `overlapping-rules-invalid`, `template-region-nesting-invalid` and
`expansion-target-schema-invalid` show the answers. No rule stays on the list of
disagreements in `tests/rule-coverage.test.ts`.

Sources: [Validation Reports](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/conformance-and-roadmap.md#validation-reports),
[Edition 0.1.2](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/schema/docs/migration-0.1.md#edition-012).
