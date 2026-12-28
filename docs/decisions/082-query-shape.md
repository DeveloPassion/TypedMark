# The shape of a query

Status: 2026-12-28. Implements [#113](https://github.com/DeveloPassion/TypedMark/issues/113),
and answers the second point of [#114](https://github.com/DeveloPassion/TypedMark/issues/114).

## Decision

- **A predicate is read by its `kind`.** The published JSON Schema lists the predicates in a
  `oneOf`, and a validator tries each branch. `all` and `any` both hold predicates, so each level
  took twice the time: 1.2 seconds for 18 levels. When `src/schema-registry.ts` loads the schema of
  a query or of an expansion, `src/schema-choices.ts` writes such a `oneOf` as a choice by `kind`, and then by
  `operator`. A query with 400 levels takes 3 milliseconds. Views, datasets, and expansions hold
  the same schema, so they have the same check.
- **It accepts the same queries.** The published files stay as they are. The choice is made only when
  each branch requires the key and lists its values, and when no value is in two branches. Any other
  `oneOf` stays. A test compares both forms on 3,000 random queries.
- **Other schemas stay as they are.** The configuration and the automations also have such a `oneOf`, but
  none of them holds itself, and the code of a finding there depends on the errors of the branches.
- **One short message.** `src/schema-messages.ts` gives at most three problems, each with its place,
  the wrong value, and the allowed values: `where.operator is "in", and must be one of exists, equals, ...`.
  Only the errors of the predicate that the author means are left. A second validator gives the part of the
  schema behind each error. It takes long to make, so only a wrong query makes it. A pattern says little to a
  reader, so a wrong path or name says in words what it must be. Before, one missing `value`
  below 6 levels gave 643,000 characters.

- **A related note is asked once.** Each level of `relationship` asked its predicate again for each note
  that led to a related note. With 4 notes that link to each other, 12 levels took 19 seconds. The
  answer for a predicate and a related note is now kept during the evaluation.
- **A newer patch version has fewer warnings.** There, an unknown key in the query of an expansion is a
  warning (`FND-11`) beside the error. The branches that the author did not mean gave the same warning again, for each key that
  they do not know. They are gone. When the kind or the operator is not known either, only that is
  named.

## A field that only has its default

A type declares `status` with the default `open`, and a note does not have the field. The text of the
specification gives each answer, and the golden query case `effective-default-and-stored-presence` holds them:

| Question | Answer | Rule |
| --- | --- | --- |
| `status` `equals` `open` | the note matches, because a comparison uses the effective value | `CM-331`, `FDR-120` |
| `status` `exists` `true` | the note does not match, because the file does not have the field | `CM-388` |
| the column `status` | null, because a projection gives the value of the file | `CM-365` |

The engine treats the other operators like `equals`. For `regex`, `contains_any`, and `contains_all`, the text
is less clear, because `CM-340`, `CM-343`, and `CM-344` say "stored"
([TypedMarkSpecification#229](https://github.com/DeveloPassion/TypedMarkSpecification/issues/229)).

So nothing changes in the engine. A row says what is in the file, and its `provenance` is null for this
field, so a program can tell that nothing is stored. `read` has the default in `effective`.

## Limits

- The message names three problems, and the number of the others.
- A name inside the definition of a mapped field keeps the pattern of its JSON Schema as the message.
- Lists with tens of thousands of predicates, `group_by` names, or allowed values take some seconds, because
  the validator compares or copies them again and again.
