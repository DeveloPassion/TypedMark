import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit, EditError, type EditPlan } from "./edits";
import type { Severity, ValidationResult } from "./types";
import { validateCollection } from "./validator";

export interface AddedFinding {
  /** The path of the note before the change. */
  path: string;
  severity: Severity;
  rule: string;
  field?: string;
  message: string;
}

/** The findings of `after` without a counterpart in `before`, on the path that each note has before the moves. */
export function addedFindings(
  before: ValidationResult[],
  after: ValidationResult[],
  change: { path: string; targetPath: string; moves: Array<{ from: string; to: string }> },
): ValidationResult[] {
  const origin = new Map(change.moves.map(({ from, to }) => [to, from]));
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
  // A duplicate is reported on the last of its notes, and a new path can make that another note.
  const moved = (result: ValidationResult) =>
    result.code === "duplicate_unique_value" &&
    result.message.endsWith(` ${change.targetPath}`) &&
    before.some(
      ({ code, field, path, message }) => code === result.code && field === result.field && path === change.path && message.endsWith(` ${result.path}`),
    );
  return without(changed, () => true).filter((result) => !moved(result));
}

/** The errors and warnings that an edit or a rename adds to the collection; undefined when a copy cannot show them. */
export function findingsOfEdit(collectionRoot: string, schemaDirectory: string, notePath: string, plan: EditPlan): AddedFinding[] | undefined {
  if (plan.unresolved.length) return undefined;
  if (!plan.files.length && !plan.removed.length && !plan.carried.length && !plan.recased?.length) return [];
  const stage = mkdtempSync(join(tmpdir(), "typedmark-edit-"));
  try {
    copyNotes(realpathSync(collectionRoot), stage);
    const validate = () =>
      validateCollection({ collectionRoot: stage, schemaDirectory, mode: "instantiated_collection" }).results.filter(({ severity }) => severity !== "info");
    const before = validate();
    applyEdit(stage, plan);
    const path = notePath.normalize("NFC");
    const targetPath = plan.moves.find(({ from }) => from === path)?.to ?? path;
    return addedFindings(before, validate(), { path, targetPath, moves: plan.moves }).map(({ path, severity, rule_id, field, code, message }) => ({
      path,
      severity,
      rule: rule_id,
      ...(field === undefined ? {} : { field }),
      message: `${code}: ${message}`,
    }));
  } catch (error) {
    // The write itself says why it stops.
    if (error instanceof EditError) return undefined;
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Copies the Markdown files. A link needs only the name of another file, so that one is empty in the copy. */
function copyNotes(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.isSymbolicLink()) continue;
    const [from, to] = [join(source, entry.name), join(target, entry.name)];
    if (entry.isDirectory()) copyNotes(from, to);
    else if (/\.md$/iu.test(entry.name)) copyFileSync(from, to);
    else if (entry.isFile()) writeFileSync(to, "");
  }
}
