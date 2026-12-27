# TypedMark 0.4.0 conformance evidence

Recorded on 2026-12-27 with tooling 0.10.0 (`04b05d9125d73f1905fbab08f127899c2c5fc3e1`).
[conformance.json](conformance.json) is the unmodified output of `bun run conformance`
for the specification `43470f2` (tag `0.4.0`): 175 of 175 vectors
and 55 of 55 query cases passed. No collection changed during the run. The two vectors
that did not run need an adapter that does not support Views.

The CI of the same commit checks it against the vectors of the lines 0.1 (tag `0.1.2`),
0.2 (tag `0.2.0`), and 0.3 (tag `0.3.0`), one job for each line.
