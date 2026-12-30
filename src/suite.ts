import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { schemasIn } from "./folder";
import { getCapabilities, runConformanceVector } from "./adapter";
import { FrontmatterError, parseMarkdown } from "./frontmatter";
import { readVectorContext, selectVectorCapabilities } from "./vector-context";
import type { QueryCaseResult } from "./query-vectors";
import type { WriteCaseResult } from "./writer-vectors";
import type { AdapterCapabilities, ExtensionMap, ValidationReport } from "./types";

export interface RunSuiteInput {
  goldenDirectory: string;
  schemaDirectory: string;
  specificationRevision: string;
  /** The edition for which the vectors were written. It decides no version that an artifact declares. */
  referenceEdition?: string;
  adapterRevision: string;
  startedAt: string;
  finishedAt?: string;
}

export interface ConformanceEvidence {
  specification_revision: string;
  reference_edition?: string;
  adapter_revision: string;
  started_at: string;
  finished_at: string;
  capabilities: AdapterCapabilities;
  summary: { discovered: number; executed: number; passed: number; failed: number; skipped: number; changed: number };
  query_summary: { executed: number; passed: number; failed: number; skipped: number };
  write_summary: { executed: number; passed: number; failed: number };
  vectors: Array<{
    name: string;
    status: "passed" | "failed" | "not_run_unsupported" | "not_run_precondition";
    collection_changed: boolean;
    differences: string[];
    unsupported_extensions?: string[];
    precondition_extensions?: string[];
    skip_reason?: string;
    requested_extensions?: ExtensionMap;
    actual_report?: ValidationReport;
    query_results?: QueryCaseResult[];
    write_results?: WriteCaseResult[];
  }>;
}

export async function runConformanceSuite(input: RunSuiteInput): Promise<ConformanceEvidence> {
  const capabilities = getCapabilities();
  const registry = schemasIn(input.schemaDirectory);
  const names = (await readdir(input.goldenDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const vectors = [];
  for (const name of names) {
    const vectorDirectory = join(input.goldenDirectory, name);
    // Malformed configuration is the validator's finding, not a fabricated
    // capability requirement or a reason to skip a negative vector.
    let config: Record<string, unknown> = {};
    try {
      config = parseMarkdown(await readFile(join(vectorDirectory, "collection", "typedmark.md"))).data;
    } catch (error) {
      if (!(error instanceof FrontmatterError)) throw error;
    }
    const selection = selectVectorCapabilities(
      (config.extensions ?? {}) as ExtensionMap,
      capabilities.extensions,
      readVectorContext(vectorDirectory, registry),
    );
    if (selection.skip) {
      vectors.push({
        name,
        status: selection.skip.status,
        collection_changed: false,
        differences: [],
        ...(selection.skip.status === "not_run_unsupported"
          ? { unsupported_extensions: selection.skip.extensions }
          : { precondition_extensions: selection.skip.extensions }),
        skip_reason: selection.skip.reason,
      });
      continue;
    }
    const result = await runConformanceVector({
      vectorDirectory: join(input.goldenDirectory, name),
      schemaDirectory: input.schemaDirectory,
      supportedExtensions: capabilities.extensions,
      referenceEdition: input.referenceEdition,
    });
    vectors.push({
      name,
      status: result.differences.length === 0 && !result.collectionChanged ? ("passed" as const) : ("failed" as const),
      collection_changed: result.collectionChanged,
      differences: result.differences,
      actual_report: result.actual,
      requested_extensions: result.requestedExtensions,
      ...(result.queryResults.length ? { query_results: result.queryResults } : {}),
      ...(result.writeResults.length ? { write_results: result.writeResults } : {}),
    });
  }
  const queries = vectors.flatMap((vector) => ("query_results" in vector ? (vector.query_results ?? []) : []));
  const writes = vectors.flatMap((vector) => ("write_results" in vector ? (vector.write_results ?? []) : []));
  return {
    specification_revision: input.specificationRevision,
    ...(input.referenceEdition === undefined ? {} : { reference_edition: input.referenceEdition }),
    adapter_revision: input.adapterRevision,
    started_at: input.startedAt,
    finished_at: input.finishedAt ?? new Date().toISOString(),
    capabilities,
    summary: {
      discovered: vectors.length,
      executed: vectors.filter((vector) => vector.status === "passed" || vector.status === "failed").length,
      passed: vectors.filter((vector) => vector.status === "passed").length,
      failed: vectors.filter((vector) => vector.status === "failed").length,
      skipped: vectors.filter((vector) => vector.status.startsWith("not_run_")).length,
      changed: vectors.filter((vector) => vector.collection_changed).length,
    },
    vectors,
    query_summary: {
      executed: queries.filter(({ status }) => status === "passed" || status === "failed").length,
      passed: queries.filter(({ status }) => status === "passed").length,
      failed: queries.filter(({ status }) => status === "failed").length,
      skipped: queries.filter(({ status }) => status === "not_run_precondition").length,
    },
    write_summary: {
      executed: writes.length,
      passed: writes.filter(({ status }) => status === "passed").length,
      failed: writes.filter(({ status }) => status === "failed").length,
    },
  };
}
