import { existsSync } from "node:fs";
import { join } from "node:path";
import { InputError } from "./errors";
import { exactJson } from "./exact-reading";
import { queryCollection, QueryError, type QueryResult } from "./query";
import type { SchemaRegistry } from "./schema-registry";
import { isImplementedLine } from "./specification-lines";
import type { ExtensionMap } from "./types";
import { readJson } from "./utf8";

export interface QueryCaseResult {
  name: string;
  status: "passed" | "failed" | "not_run_precondition";
  differences: string[];
  actual_result?: QueryResult;
  error_rule?: string;
  skip_reason?: string;
}
interface QueryCase {
  name: string;
  query_version: string;
  query: { specification_version: string; select: Array<{ as: string }> };
  expected_result?: Omit<QueryResult, "provenance">;
  expected_error?: string;
}

export function runQueryCases(
  vectorDirectory: string,
  collectionRoot: string,
  schemaDirectory: string,
  enabled: ExtensionMap,
  registry: SchemaRegistry,
): QueryCaseResult[] {
  const path = join(vectorDirectory, "query-cases.json");
  if (!existsSync(path)) return [];
  if (enabled["typedmark:queries"] !== "0.1.0") throw new InputError("Query cases require the enabled typedmark:queries contract");
  const input: unknown = readJson(path);
  const errors = registry.validate("conformance-query.schema.json", input);
  if (errors.length) throw new InputError(`Invalid query cases: ${errors.map((error) => error.message).join("; ")}`);
  const cases = input as QueryCase[];
  if (new Set(cases.map((entry) => entry.name)).size !== cases.length) throw new InputError("Duplicate query case names");
  return cases.map((entry) => {
    const result: QueryCaseResult = { name: entry.name, status: "passed", differences: [] };
    // A case for a line that a tool does not have ends when this one implements the line. It is no pass.
    if (entry.expected_error === "CM-405" && isImplementedLine(entry.query.specification_version))
      return { ...result, status: "not_run_precondition", skip_reason: `This tool implements the line of ${entry.query.specification_version}` };
    try {
      const actual = queryCollection({ collectionRoot, schemaDirectory, queryVersion: entry.query_version, query: entry.query });
      result.actual_result = actual;
      const { provenance: _provenance, ...withDetails } = actual;
      // Reasons are optional (QRY-3): they are compared only when the case lists them, and without the free-text message.
      const normalized = unreadableAsListed(reasonsAsListed(withDetails, entry.expected_result?.skipped_details), entry.expected_result?.unreadable);
      if (entry.expected_error || exactJson(canonical(normalized)) !== exactJson(canonical(withoutReasonMessages(entry.expected_result)))) {
        result.differences.push("Query result differs from the expected normalized result");
      }
      const aliases = entry.query.select.map((column) => column.as);
      if (actual.rows.some((row) => JSON.stringify(Object.keys(row)) !== JSON.stringify(aliases)))
        result.differences.push("Projection alias order differs from select order");
    } catch (error) {
      if (error instanceof QueryError) {
        result.error_rule = error.rule_id;
        if (entry.expected_error !== error.rule_id) result.differences.push(`Unexpected query failure: ${error.message}`);
      } else result.differences.push(`Operational failure: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (result.differences.length) result.status = "failed";
    return result;
  });
}

type Reasons = Array<{ path: string; results: Array<{ code: string; rule_id: string; field?: string; message?: string }> }>;

const dropMessage = ({ message: _message, ...reason }: Reasons[number]["results"][number]) => reason;

function withoutReasonMessages<T extends { skipped_details?: Reasons; unreadable?: Reasons }>(result: T | undefined): T | undefined {
  if (!result) return result;
  const strip = (details: Reasons) => details.map((detail) => ({ ...detail, results: detail.results.map(dropMessage) }));
  return {
    ...result,
    ...(result.skipped_details ? { skipped_details: strip(result.skipped_details) } : {}),
    ...(result.unreadable ? { unreadable: strip(result.unreadable) } : {}),
  };
}

/** Unreadable notes are optional (QRY-5): compared only when the case lists them, on path, code, rule and field. */
function unreadableAsListed<T extends { unreadable?: Reasons }>(actual: T, listed: Reasons | undefined): T {
  const { unreadable, ...rest } = actual;
  if (!listed || !unreadable) return rest as T;
  return { ...rest, unreadable: narrowReasons(unreadable, listed) } as T;
}

function narrowReasons(actual: Reasons, listed: Reasons): Reasons {
  const key = (reason: { code: string; rule_id: string; field?: string }) => JSON.stringify([reason.code, reason.rule_id, reason.field ?? null]);
  const wanted = new Map(listed.map((detail) => [detail.path, new Set(detail.results.map(key))]));
  return actual.map((detail) => {
    const keep = wanted.get(detail.path);
    const seen = new Set<string>();
    const results = detail.results.filter((reason) => keep?.has(key(reason)) && !seen.has(key(reason)) && seen.add(key(reason))).map(dropMessage);
    return { ...detail, results };
  });
}

/**
 * Reasons are optional (QRY-3): an actual result is compared on them only when the case lists them, only on the
 * listed reasons (code, rule, field), and without the free-text message.
 */
function reasonsAsListed<T extends { skipped_details?: Reasons }>(actual: T, listed: Reasons | undefined): T {
  const { skipped_details, ...rest } = actual;
  if (!listed || !skipped_details) return rest as T;
  const key = (reason: { code: string; rule_id: string; field?: string }) => JSON.stringify([reason.code, reason.rule_id, reason.field ?? null]);
  const wanted = new Map(listed.map((detail) => [detail.path, new Set(detail.results.map(key))]));
  const narrowed = skipped_details.map((detail) => {
    const keep = wanted.get(detail.path);
    const seen = new Set<string>();
    const results = detail.results.filter((reason) => keep?.has(key(reason)) && !seen.has(key(reason)) && seen.add(key(reason))).map(dropMessage);
    return { ...detail, results };
  });
  return { ...rest, skipped_details: narrowed } as T;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, canonical(child)]),
    );
  return value;
}
