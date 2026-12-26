# Publish clarifications as 0.1.1 and support a second line when one exists

Status: 2026-12-25. The second line started with the [line 0.2 decision](071-line-0.2.md).

## Decision

Nine open points were collected for specification 0.2.0. Before `1.0.0`, a new
minor version is a new compatibility line: a tool for `0.1` does not read `0.2`
artifacts, and every collection needs a migration. These nine points do not
justify that cost on their own, so they are sorted by what they change.

- Edition 0.1.1 takes the points where the text was silent, ambiguous, or
  contradictory: the scaffold in an update, canonical serialization, the merge
  of the remaining configuration keys, and the vendor metadata of a replaced
  artifact (DeveloPassion/TypedMarkSpecification#204, #209, #210, #211).
- The 0.2.0 milestone keeps the points that change a result or add a contract
  (#205, #206, #207, #208, #213). It starts with the first change that is worth
  a migration, and these points go with it.

Artifacts can keep `specification_version: 0.1.0`, because 0.1.1 adds no construct.
The tooling follows the clarifications and still names `0.1.0` as the highest
version it implements: an artifact that declares `0.1.1` is evaluated on a
best-effort basis, and sources with different versions stop a composition.

### When the second line starts

- The pages of the specification describe the newest line. An earlier line stays
  readable at its tag, with its JSON Schemas and golden vectors. A ledger lists
  every breaking change (`FND-14`).
- The tooling carries the JSON Schemas of each line it implements and selects
  them by the line that an artifact declares (`FND-6`), not by collection.
- The rules stay in one code base. Code asks for the line only where a rule
  differs; there is no copy of the validator for each line.
- Conformance runs once for each line, with the vectors at the tag of that line.

## Consequences

- No second line is built before it has content.
- The version checks that now compare with `0.1.0` in many files move behind one
  function when the second line starts, not before.
