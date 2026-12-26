# TypedMark 0.2.0 conformance evidence

Recorded on 2026-12-26 with tooling 0.8.0 (`f9ccf3eff11833fd09d2d6e55fd219424063895a`).
Each file is the unmodified output of `bun run conformance`.

| Line | Specification | Vectors | Query cases | Record |
| --- | --- | --- | --- | --- |
| 0.2 | `5b8fdc8` (tag `0.2.0`) | 168 of 168 passed, 2 not run | 55 of 55 passed | [conformance.json](conformance.json) |
| 0.1 | `f9d3c61` (tag `0.1.2`) | 166 of 166 passed, 2 not run | 54 of 54 passed, 1 not run | [conformance-line-0.1.json](conformance-line-0.1.json) |

No collection changed during a run. The two vectors that did not run need an adapter
that does not support Views. The query case of line 0.1 that did not run expects that
line 0.2 is unsupported, which is no longer true.
