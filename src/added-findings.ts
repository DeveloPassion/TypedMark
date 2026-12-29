import type { PlannedFiles } from "./collection-model";
import type { EditPlan } from "./edits";
import { logicalPath } from "./names-on-disk";
import type { Severity, ValidationResult } from "./types";
import { readCollectionModel, type Reuse } from "./validator";

export interface AddedFinding {
  /** The path of the note after the change. */
  path: string;
  severity: Severity;
  rule: string;
  field?: string;
  message: string;
}
type Move = { from: string; to: string };

/** The findings of `after` without a counterpart in `before`, on the path that each note has before the moves. */
export function addedFindings(before: ValidationResult[], after: ValidationResult[], moves: readonly Move[]): ValidationResult[] {
  const origin = new Map(moves.map(({ from, to }) => [to, from]));
  // A message can name a path that changes, so it does not make a finding new.
  const key = ({ message: _, fix: __, ...rest }: ValidationResult) => JSON.stringify(Object.entries(rest).sort());
  const known = new Map<string, string[]>();
  for (const result of before) {
    const messages = known.get(key(result));
    if (messages) messages.push(result.message);
    else known.set(key(result), [result.message]);
  }
  const without = (results: ValidationResult[], same: (known: string, message: string) => boolean) =>
    results.filter((result) => {
      const messages = known.get(key(result)) ?? [];
      const index = messages.findIndex((message) => same(message, result.message));
      if (index >= 0) messages.splice(index, 1);
      return index < 0;
    });
  // Equal messages pair up first, so that the finding that is left is the new one.
  const changed = without(
    after.map((result) => ({ ...result, path: origin.get(result.path) ?? result.path })),
    (message, other) => message === other,
  );
  // A duplicate is reported on the later of its notes, and a new path can make that another note of the same group.
  const first = ({ field, message }: ValidationResult) => message.slice(`${field} duplicates `.length);
  const group = (field: string | undefined, path: string) => JSON.stringify([field, path]);
  const groups = new Map<string, string>();
  for (const result of before)
    if (result.code === "duplicate_unique_value") {
      groups.set(group(result.field, result.path), first(result));
      groups.set(group(result.field, first(result)), first(result));
    }
  const duplicated = (result: ValidationResult) => {
    if (result.code !== "duplicate_unique_value") return false;
    const other = first(result);
    const known = groups.get(group(result.field, result.path));
    return known !== undefined && known === groups.get(group(result.field, origin.get(other) ?? other));
  };
  return without(changed, () => true).filter((result) => !duplicated(result));
}

/** The findings that a repair adds. A note in a wrong place can have another reason for that after it, and that is no new problem (CR-113). */
export function findingsAddedByRepair(before: ValidationResult[], after: ValidationResult[], moves: readonly Move[]): ValidationResult[] {
  const misplaced = new Set(before.flatMap(({ path, code, severity }) => (code === "path" && severity === "error" ? [path] : [])));
  return addedFindings(before, after, moves).filter(({ path, code }) => code !== "path" || !misplaced.has(path));
}

const visible = (results: ValidationResult[]) => results.filter(({ severity }) => severity !== "info");

/** The files of the collection as the plan leaves them, for a model of a change that is not written yet. */
export function plannedFiles(plan: EditPlan): PlannedFiles {
  return {
    content: new Map(plan.files.map(({ path, content }) => [path, Buffer.from(content)])),
    removed: new Set(plan.removed),
    moved: new Map(plan.carried.map(({ from, to }) => [from, to])),
    folders: (plan.recased ?? []).map(({ from, to }) => ({ from, to })),
  };
}

/**
 * What an edit, a rename, or a repair (without a path) makes worse: the errors and warnings that it adds, and
 * each one that is left on a field that it sets. Undefined when the plan is not complete,
 * or when the collection cannot be read any more: that never stops a write.
 */
export function findingsOfEdit(
  collectionRoot: string,
  schemaDirectory: string,
  notePath: string,
  plan: EditPlan,
  set: readonly string[] = [],
  written = false,
  reuse: Reuse = {},
): AddedFinding[] | undefined {
  if (plan.unresolved.length || !plan.before) return undefined;
  const note = notePath && logicalPath(notePath);
  const target = new Map(plan.moves.map(({ from, to }) => [from, to]));
  let after: ValidationResult[];
  try {
    const known = written ? undefined : plan.after;
    after = visible(
      known ?? readCollectionModel({ collectionRoot, schemaDirectory }, written ? reuse : { ...reuse, planned: plannedFiles(plan) }).report.results,
    );
  } catch {
    return undefined;
  }
  const added = new Set(
    (note ? addedFindings : findingsAddedByRepair)(visible(plan.before), after, plan.moves).map((result) =>
      JSON.stringify([target.get(result.path) ?? result.path, result.rule_id, result.field, result.message]),
    ),
  );
  const assigned = ({ path, field }: ValidationResult) => path === (target.get(note) ?? note) && field !== undefined && set.includes(field.split(".")[0]!);
  return after
    .filter((result) => assigned(result) || added.has(JSON.stringify([result.path, result.rule_id, result.field, result.message])))
    .map(({ path, severity, rule_id, field, code, message }) => ({
      path,
      severity,
      rule: rule_id,
      ...(field === undefined ? {} : { field }),
      message: `${code}: ${message}`,
    }));
}
