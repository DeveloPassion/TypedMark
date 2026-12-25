# Each reported rule has a golden vector or a reason

Status: completes DeveloPassion/TypedMarkSpecification#30, 2026-12-25.

## Decision

The golden vectors are the shared proof that two tools read the specification the same
way. The validator could report many rules that no expected report named, so another tool
had no case to compare with. The specification now has vectors for them, and a test keeps
it so.

`tests/rule-coverage.test.ts` reads the rule identifiers in the modules that validation
and queries load. Each one must be in an expected report or in an expected query error. If
not, it must be in the list of the test, under the reason why no vector shows it. The
test also fails when a rule in that list gets a vector, so the list stays true.

A new rule in the validator thus asks for a vector in the specification, in the same work.

## Limits

- A vector shows that a rule is reported, not that each way to break it is found.
- Rules that only writers apply are outside of this: writer behavior has tests in this
  repository, as in [decision 040](040-edits-and-renames.md).
- An identifier that code builds from parts is not seen. The validator has none.
- Rules on which the text and the validator do not agree yet have their own reason in the
  list, and their own issue (DeveloPassion/TypedMarkSpecification#216). The first ones
  (#63 to #66) are corrected in [decision 066](066-findings-cite-the-text.md).

Two vectors need a tool without support for Views. This adapter does not run them and
does not switch the support off to make them pass; see the
[runner guide](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/schema/docs/conformance-runner.md).
