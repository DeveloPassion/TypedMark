# Integers with all of their digits

Status: 2026-12-28. Implements [#101](https://github.com/DeveloPassion/TypedMark/issues/101) and the first point of
[#114](https://github.com/DeveloPassion/TypedMark/issues/114).
Extends the [creation decision](076-create-and-refresh.md), the [read decision](077-read-commands.md), and the
[server decision](080-mcp-server.md).

## Decision

- **An integer above 2^53 is a `bigint`, and each other one is a number.** A JavaScript number has 9007199254740992 and
  9007199254740993 as the same value, so two values were equal, a limit let a value through, and a sequence stopped.
  `integerOf` in `src/exact-reading.ts` is the one place that chooses. An integer thus has only one form, and `===` is right for two of them.
- **The reader gives the digits, and nothing after it has to look at the text again.** `parseMarkdown` does it for notes,
  schemas, the configuration, datasets, and views, and `parseJson` for the JSON of an expansion and of a query file. Both
  look first for 16 digits in a row, or a long `0x` or `0o`. Only a text that has them is read a second time. The limit on
  aliases counts in the first reading.
- **`compareNumbers` compares each pair of numbers,** also an integer with a decimal, without a conversion. The limits,
  the allowed values, `const_value`, the conditions, the filters, the order, the groups, and the uniqueness use it or a key with each digit.
- **A path, a sequence, and an expansion have each digit.** A sequence goes on after 2^53. In a field for
  numbers, an expansion shows the binary64 value, because `RHT-117` asks for that text. The file keeps its digits.
- **A rollup of integers is exact** for `sum`, `min`, and `max`. A mean is a number.
- **JSON has a text for such an integer, and says so.** Many readers of JSON round a large number without a word. `query` and `view`
  now do as `read` does: the text has the digits, and `numbers_as_text` lists the columns, each once and in
  their order. It is absent when there is none. An integer that a number writes with the same digits, such as 9007199254740992, stays a number.
  The result of a query in the code has the `bigint`, and no such list.
- **The JSON Schemas see a number,** because AJV has no `bigint`. They test only the shape of a file. Two different integers
  of one file stay different there, because `allowed_values` cannot have a value twice.
- **The refusals are gone.** `create` stopped when a path, a limit, a default, or an expansion used a rounded integer,
  `edit` and `retype` did not take one, the refresh left an expansion as it was, and the server refused one in a query.

## Limits

- A decimal is a binary64 number, as before. A writer refuses one with more digits than a number keeps, and `read` shows it as text.
- A JavaScript number above 2^53 is still refused by the server, because the code can have rounded it. It takes a `BigInt`.

## Verification

`tests/exact-integers.test.ts` has the cases of both issues. It also makes random integers near 2^53, 2^60, 10^21, and 10^30, and
compares the tool with `BigInt`: the filters, the order, the groups, the limits, the allowed values, `const_value`, `unique`, the
defaults, the paths, the expansions, and the digits after `create`, `edit`, and `retype`.

Sources: [Field Definition Reference](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/field-definition-reference.md),
[Content Expansion](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/content-expansion.md),
[Systems, Composition, and Evolution](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/systems-composition-evolution.md).
