import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { schemasIn } from "../src/folder";
import { runConformanceSuite } from "../src/suite";

const specificationRoot = resolve(import.meta.dir, "../../TypedMarkSpecification");
const schemaDirectory = join(specificationRoot, "schema", "json-schema");

test("records reproducible evidence for every golden vector", async () => {
  const evidence = await runConformanceSuite({
    goldenDirectory: join(specificationRoot, "schema", "fixtures", "golden"),
    schemaDirectory,
    specificationRevision: "spec-test-revision",
    adapterRevision: "adapter-test-revision",
    startedAt: "2026-09-08T08:00:00.000Z",
    finishedAt: "2026-09-08T08:01:00.000Z",
  });

  expect(evidence.summary).toEqual({ discovered: 190, executed: 188, passed: 188, failed: 0, skipped: 2, changed: 0 });
  expect(evidence.query_summary).toEqual({ executed: 63, passed: 63, failed: 0, skipped: 0 });
  expect(evidence.write_summary).toEqual({ executed: 36, passed: 36, failed: 0 });
  expect(evidence.specification_revision).toBe("spec-test-revision");
  expect(evidence.adapter_revision).toBe("adapter-test-revision");
  expect(evidence.vectors.map((vector) => vector.name)).toContain("unsupported-required-extension");
  expect(evidence.vectors.find((vector) => vector.name === "limited-required-extension")?.requested_extensions).not.toHaveProperty("typedmark:systems");
  expect(
    evidence.vectors.filter((vector) => !vector.status.startsWith("not_run_")).every((vector) => vector.differences.length === 0 && !vector.collection_changed),
  ).toBe(true);
  expect(evidence.vectors.filter((vector) => vector.status === "not_run_precondition").map((vector) => vector.name)).toEqual([
    "conflicting-extension-dependency",
    "missing-extension-dependency",
  ]);
  expect(evidence.vectors.filter((vector) => vector.status === "not_run_unsupported")).toEqual([]);
}, 300_000);

test("checked-in evidence contains schema-valid reports and a passing summary", () => {
  const evidence = JSON.parse(readFileSync(resolve(import.meta.dir, "../evidence/0.1.0/conformance.json"), "utf8"));
  expect(evidence.summary).toEqual({ discovered: 168, executed: 166, passed: 166, failed: 0, skipped: 2, changed: 0 });
  expect(evidence.query_summary).toEqual({ executed: 55, passed: 55, failed: 0 });
  const registry = schemasIn(schemaDirectory);
  for (const vector of evidence.vectors) {
    if (vector.actual_report) expect(registry.validate("validation-report.schema.json", vector.actual_report), vector.name).toEqual([]);
  }
});

test("checked-in example exercise records bounded instantiation and offline validation", () => {
  const exercise = JSON.parse(readFileSync(resolve(import.meta.dir, "../evidence/0.1.0/system-exercise.json"), "utf8"));
  expect(exercise).toMatchObject({
    source_changed: false,
    publishing_identity_removed: true,
    export_changed: false,
    offline_source_removed: true,
    offline_target_changed: false,
    mandatory_tags_present: ["typedmark/example"],
    migration_readiness: { status: "manual_resolution_required" },
    composition_sources: [{ name: "@developassion/typedmark-example", version: "0.1.0" }],
  });
  expect(exercise.created_paths).toContain("Notes/Welcome.md");
  const registry = schemasIn(schemaDirectory);
  for (const report of [exercise.source_report, exercise.instance_report, exercise.offline_report]) {
    expect(registry.validate("validation-report.schema.json", report)).toEqual([]);
    expect(report).toMatchObject({ evaluation: "complete", valid: true, results: [] });
  }
});

test("the vectors of line 0.1 keep their meaning under a tool that has line 0.2 too", async () => {
  const goldenDirectory = mkdtempSync(join(tmpdir(), "typedmark-suite-"));
  try {
    const golden = join(specificationRoot, "schema", "fixtures", "golden");
    for (const name of ["query-errors", "core-valid"]) cpSync(join(golden, name), join(goldenDirectory, name), { recursive: true });
    const cases = join(goldenDirectory, "query-errors", "query-cases.json");
    writeFileSync(cases, readFileSync(cases, "utf8").replace('"specification_version": "9.0.0"', '"specification_version": "0.2.0"'));
    // A collection of a newer version of the line is reported under the edition of the vectors.
    const root = join(goldenDirectory, "core-valid", "collection", "typedmark.md");
    writeFileSync(root, readFileSync(root, "utf8").replace("specification_version: 0.5.0", "specification_version: 0.1.99"));
    const evidence = await runConformanceSuite({
      goldenDirectory,
      schemaDirectory,
      specificationRevision: "spec-test-revision",
      adapterRevision: "adapter-test-revision",
      startedAt: "2026-09-08T08:00:00.000Z",
      finishedAt: "2026-09-08T08:01:00.000Z",
      referenceEdition: "0.1.0",
    });
    expect(evidence).toMatchObject({ reference_edition: "0.1.0", query_summary: { failed: 0, skipped: 1 } });
    const query = evidence.vectors.find(({ name }) => name === "query-errors") as unknown as { status: string; query_results: unknown[] };
    expect(query.status).toBe("passed");
    expect(query.query_results).toContainEqual(expect.objectContaining({ name: "unsupported-descriptor-line", status: "not_run_precondition" }));
    const newer = evidence.vectors.find(({ name }) => name === "core-valid");
    expect(newer).toMatchObject({ actual_report: { specification_version: "0.1.0", evaluation: "incomplete" } });
  } finally {
    rmSync(goldenDirectory, { recursive: true, force: true });
  }
}, 300_000);
