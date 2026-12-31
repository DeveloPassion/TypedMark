import { digitsOfInteger, integerOf, type Integer } from "./exact-reading";
import { compareNumbers, isInteger, isNumber } from "./field-values";
import type { CollectionModel } from "./collection-model";
import type { FieldDefinition } from "./field-values";
import { admittedBy, parseNoteLink, resolveNoteLink } from "./note-links";
import { compareUnicodeCodePoints } from "./order";
import { matchesNoteType } from "./reuse";
import { components } from "./cycles";
import { followsLine02 } from "./specification-lines";
import type { Descriptor, QueryEvaluation } from "./query-engine";

export interface TreeRow {
  path: string;
  /** Resolved parent note paths, inside or outside the result. */
  parents: string[];
}
export interface TreeNode {
  path: string;
  context: boolean;
  children: TreeNode[];
}
export interface TreeOptions {
  context?: "none" | "ancestors";
  /** Resolved parents of a note outside the result, or undefined when it is not a non-deleted managed note (CM-591). */
  contextParents?: (path: string) => string[] | undefined;
  /** The specification version of the view, which decides the extra root of a cycle (CM-589). */
  version?: string;
}
export type TreeMove = { kind: "set_field"; field: string; value: string | unknown[] } | { kind: "unset_field"; field: string };

export class TreeMoveError extends Error {
  constructor(
    readonly rule_id: string,
    message: string,
  ) {
    super(`${rule_id}: ${message}`);
  }
}

/** Arrange result rows, in portable-query order, under their parents (CM-584 to CM-592). */
export function arrangeTree(rows: TreeRow[], options: TreeOptions = {}): TreeNode[] {
  const position = new Map(rows.map((row, index) => [row.path, index]));
  const context = new Set<string>();
  const parents = new Map<string, string[]>();
  // Parents in the result, plus context ancestors read through the same field (CM-584, CM-591).
  const pending: TreeRow[] = [...rows];
  for (let next = 0; next < pending.length; next++) {
    const { path, parents: targets } = pending[next]!;
    const own: string[] = [];
    for (const target of new Set(targets)) {
      if (target === path) continue;
      if (!position.has(target)) {
        if (options.context !== "ancestors") continue;
        if (!context.has(target)) {
          const above = options.contextParents?.(target);
          if (above === undefined) continue;
          context.add(target);
          pending.push({ path: target, parents: above });
        }
      }
      own.push(target);
    }
    parents.set(path, own);
  }
  const children = new Map<string, string[]>();
  for (const [child, above] of parents)
    for (const parent of above) {
      const known = children.get(parent);
      if (known) known.push(child);
      else children.set(parent, [child]);
    }
  const climbed = new Set<string>();
  // A context row sorts at its earliest result-row descendant, before a result row there, then by path (CM-592).
  const keys = new Map(position);
  for (const row of rows) {
    // The first row that reaches a context row from below gives its place, and all rows above it are known then.
    const above = [...parents.get(row.path)!];
    for (let next = above.pop(); next !== undefined; next = above.pop()) {
      if (climbed.has(next)) continue;
      climbed.add(next);
      if (!keys.has(next)) keys.set(next, position.get(row.path)!);
      above.push(...parents.get(next)!);
    }
  }
  const order = (left: string, right: string) =>
    keys.get(left)! - keys.get(right)! || Number(position.has(left)) - Number(position.has(right)) || compareUnicodeCodePoints(left, right);
  for (const below of children.values()) below.sort(order);
  const placed = new Set<string>();
  // Every parent gets an occurrence; a row never repeats on its own path (CM-587, CM-588). A long chain must not end the call stack.
  const expand = (root: string): TreeNode => {
    const trail = new Set<string>();
    const node = (path: string): TreeNode => {
      placed.add(path);
      trail.add(path);
      return { path, context: context.has(path), children: [] };
    };
    const top = node(root);
    const open = [{ node: top, next: 0 }];
    while (open.length) {
      const frame = open[open.length - 1]!;
      const child = children.get(frame.node.path)?.[frame.next++];
      if (child === undefined) {
        trail.delete(frame.node.path);
        open.pop();
      } else if (!trail.has(child)) {
        const below = node(child);
        frame.node.children.push(below);
        open.push({ node: below, next: 0 });
      }
    }
    return top;
  };
  const forest = [...parents.keys()]
    .filter((path) => parents.get(path)!.length === 0)
    .sort(order)
    .map(expand);
  if (followsLine02(options.version)) {
    // A row is an ancestor of each of its own ancestors when nothing above its cycle is outside of it. Such a cycle
    // appears nowhere and gives one root, its first row, and that root leaves the other cycles as they are (CM-589).
    const roots = components(parents.keys(), (path) => parents.get(path)!).flatMap((cycle) => {
      const members = new Set(cycle);
      if (cycle.length < 2 || !cycle.every((path) => parents.get(path)!.every((parent) => members.has(parent)))) return [];
      return [cycle.reduce((first, path) => (order(path, first) < 0 ? path : first))];
    });
    for (const root of roots.sort(order)) forest.push(expand(root));
  } else for (const row of rows) if (!placed.has(row.path)) forest.push(expand(row.path));
  return forest;
}

/** How the parent column of a tree reads the parents of a note (CM-584, CM-591). */
export interface ParentLinks {
  /** The note that a stored parent link of `source` reaches; undefined for a link that reaches no managed note. */
  resolve: (source: string, item: unknown) => string | undefined;
  /** The parents of any note, also one outside the result; undefined when it is not a non-deleted managed note. */
  above: (path: string) => string[] | undefined;
}
export function parentLinks(model: CollectionModel, query: Descriptor, parent: string): ParentLinks {
  const notes = new Map(model.notes.map((note) => [note.path, note]));
  const column = query.select.find((candidate) => candidate.as === parent);
  // A context row reads its parent through the field, or through the mapped source for its type (CM-591).
  const fieldFor = (noteType: string): string | undefined =>
    column?.kind === "field"
      ? column.field
      : column?.kind === "mapped_field"
        ? column.sources.find((source) => source.note_types.some((type) => matchesNoteType(model.schemas, noteType, type)))?.field
        : undefined;
  const read = (values: Record<string, unknown>, path: string) =>
    path.split(".").reduce<unknown>((value, name) => (value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined), values);
  // A stored link resolves among the types that its field admits, as in validation (FDR-163).
  const admitted = (source: string) => {
    const note = notes.get(source);
    const field = note && fieldFor(note.noteType);
    if (!field || read(note.stored, field) === undefined) return undefined;
    const [first, ...rest] = field.split(".");
    const definition = rest.reduce<FieldDefinition | undefined>((outer, name) => outer?.fields?.[name], note.fields[first!]);
    return admittedBy(model, (definition?.type === "list" ? definition.items : definition)?.targets);
  };
  const resolve = (source: string, item: unknown): string | undefined => {
    const link = typeof item === "string" ? parseNoteLink(item) : undefined;
    if (!link) return undefined;
    try {
      const resolution = resolveNoteLink(link, source, model, admitted(source));
      return resolution.kind === "note" && notes.has(resolution.path) ? resolution.path : undefined;
    } catch {
      return undefined;
    }
  };
  const above = (path: string): string[] | undefined => {
    const note = notes.get(path);
    if (!note || note.values.deleted === true) return undefined;
    const field = fieldFor(note.noteType);
    const value = field === undefined ? undefined : read(note.values, field);
    return linksIn(value).flatMap((item) => resolve(path, item) ?? []);
  };
  return { resolve, above };
}
/** The links in a value of a parent field: one, a list of them, or none. */
export const linksIn = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** Arrange a tree view's evaluated rows, resolving its parent column as note links. */
export function viewTree(
  model: CollectionModel,
  query: Descriptor,
  evaluation: QueryEvaluation,
  tree: { parent: string; context?: "none" | "ancestors" },
): TreeNode[] {
  const { resolve, above } = parentLinks(model, query, tree.parent);
  const rows = evaluation.paths.map((path, index) => ({
    path,
    parents: linksIn(evaluation.result.rows[index]![tree.parent]).flatMap((item) => resolve(path, item) ?? []),
  }));
  return arrangeTree(rows, {
    // A view, its query, and its dataset have one version (CM-420, CM-521).
    version: query.specification_version,
    context: tree.context,
    contextParents: above,
  });
}

const noteLink = (path: string) => `[[${path.replace(/\.md$/, "")}]]`;

// Every occurrence of the moved row, with the row it sits under (null at the root), after the CM-595 checks.
function movable(forest: TreeNode[], moved: string, parent: string | null): { node: TreeNode; under: string | null }[] {
  const occurrences: { node: TreeNode; under: string | null }[] = [];
  const visit = (node: TreeNode, under: string | null) => {
    if (node.path === moved) occurrences.push({ node, under });
    for (const child of node.children) visit(child, node.path);
  };
  for (const root of forest) visit(root, null);
  if (!occurrences.length) throw new TreeMoveError("CM-595", `${moved} is not in the tree`);
  if (occurrences.some(({ node }) => node.context)) throw new TreeMoveError("CM-595", "A context row cannot be moved");
  const below = (node: TreeNode): boolean => node.path === parent || node.children.some(below);
  if (parent !== null && occurrences.some(({ node }) => below(node))) throw new TreeMoveError("CM-595", "A row cannot move under itself or its descendants");
  return occurrences;
}

/** The write that moves a row under another row, or to the root when parent is null (CM-594, CM-595). */
export function treeMove(forest: TreeNode[], field: string, moved: string, parent: string | null, link: (path: string) => string = noteLink): TreeMove {
  movable(forest, moved, parent);
  return parent === null ? { kind: "unset_field", field } : { kind: "set_field", field, value: link(parent) };
}

/**
 * The write that moves the occurrence of a row under `from` (null for a root occurrence) to `to` (null for the root)
 * when the parent field is a list of links. `items` is the row's current list and `resolve` gives an item's
 * target path. The other items keep their order (CM-595, CM-617, CM-618).
 */
export function treeListMove(
  forest: TreeNode[],
  field: string,
  moved: string,
  from: string | null,
  to: string | null,
  items: unknown[],
  resolve: (item: unknown) => string | undefined,
  link: (path: string) => string = noteLink,
): TreeMove {
  if (!movable(forest, moved, to).some(({ under }) => under === from))
    throw new TreeMoveError("CM-617", `${moved} has no occurrence ${from === null ? "at the root" : `under ${from}`}`);
  if (from === to) return { kind: "set_field", field, value: items };
  const without = from === null ? items : items.filter((item) => resolve(item) !== from);
  if (to === null) return without.length ? { kind: "set_field", field, value: without } : { kind: "unset_field", field };
  // A row already under the target only leaves its old parent; otherwise the target takes the old parent's slot.
  if (items.some((item) => resolve(item) === to)) return { kind: "set_field", field, value: without };
  if (from === null) return { kind: "set_field", field, value: [...items, link(to)] };
  const slot = items.findIndex((item) => resolve(item) === from);
  return { kind: "set_field", field, value: items.flatMap((item, index) => (index === slot ? [link(to)] : resolve(item) === from ? [] : [item])) };
}

export interface TreeRollup {
  column: string;
  aggregate: "sum" | "min" | "max" | "count" | "weighted_mean";
  weight?: string;
  state?: string;
  done_value?: number;
}
export interface RolledNode extends TreeNode {
  /** Rolled-up value per rollup column, and whether it came from children (CM-616). */
  values: Record<string, { value: Integer | null; derived: boolean }>;
  children: RolledNode[];
}

/** A sum is exact when each number is an integer. */
const sumOf = (numbers: readonly Integer[]): Integer =>
  numbers.some((value) => !isInteger(value))
    ? numbers.reduce<number>((total, next) => total + Number(next), 0)
    : integerOf(numbers.reduce<bigint>((total, next) => total + digitsOfInteger(next), 0n));

/** Roll values up each occurrence's subtree; own values win, and nothing is written (CM-612 to CM-616). */
export function rollUp(
  forest: TreeNode[],
  rollups: TreeRollup[],
  own: (path: string, column: string) => unknown,
  done: (path: string, state: string) => boolean,
): RolledNode[] {
  const number = (value: unknown) => (isNumber(value) ? value : null);
  const ownValue = (path: string, rollup: TreeRollup) =>
    rollup.done_value !== undefined && rollup.state !== undefined && done(path, rollup.state) ? rollup.done_value : number(own(path, rollup.column));
  // Weights are rolled up before the weighted means that read them (CM-611, CM-613).
  const ordered = [...rollups].sort((left, right) => Number(left.aggregate === "weighted_mean") - Number(right.aggregate === "weighted_mean"));
  // Each row contributes once per subtree, from its first occurrence in tree order (CM-612, CM-614).
  type Contributors = Map<string, { value: Integer; weight: number }>;
  interface Rolled {
    node: RolledNode;
    contributors: Record<string, Contributors>;
    counted: Record<string, Set<string>>;
  }
  const roll = (node: TreeNode): Rolled => {
    const children = node.children.map(roll);
    const values: RolledNode["values"] = {};
    const contributors: Record<string, Contributors> = {};
    const counted: Record<string, Set<string>> = {};
    for (const rollup of ordered) {
      const column = rollup.column;
      if (rollup.aggregate === "count") {
        const rows = new Set<string>();
        const here = own(node.path, column);
        if (!node.context && here !== null && here !== undefined) rows.add(node.path);
        for (const child of children) for (const path of child.counted[column]!) rows.add(path);
        counted[column] = rows;
        values[column] = { value: rows.size, derived: children.length > 0 };
        continue;
      }
      const weighted = rollups.some((other) => other.column === rollup.weight);
      const weight = Number(rollup.weight === undefined ? 1 : ((weighted ? values[rollup.weight]!.value : number(own(node.path, rollup.weight))) ?? 0));
      const mine = ownValue(node.path, rollup);
      const mineOrChildren: Contributors = new Map();
      if (mine !== null) mineOrChildren.set(node.path, { value: mine, weight });
      else
        for (const child of children) for (const [path, entry] of child.contributors[column]!) if (!mineOrChildren.has(path)) mineOrChildren.set(path, entry);
      contributors[column] = mineOrChildren;
      const entries = [...mineOrChildren.values()];
      const numbers = entries.map((entry) => entry.value);
      let value: Integer | null = null;
      if (numbers.length) {
        if (rollup.aggregate === "sum") value = sumOf(numbers);
        if (rollup.aggregate === "min") value = numbers.reduce((low, next) => (compareNumbers(next, low) < 0 ? next : low));
        if (rollup.aggregate === "max") value = numbers.reduce((high, next) => (compareNumbers(next, high) > 0 ? next : high));
        if (rollup.aggregate === "weighted_mean") {
          const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
          value = total === 0 ? Number(sumOf(numbers)) / numbers.length : entries.reduce((sum, entry) => sum + Number(entry.value) * entry.weight, 0) / total;
        }
      }
      values[column] = { value, derived: mine === null && value !== null };
    }
    return { node: { ...node, values, children: children.map((child) => child.node) }, contributors, counted };
  };
  return forest.map((node) => roll(node).node);
}

/** Roll up a view tree, reading result rows from the evaluation and context rows from their notes. */
export function viewRollups(model: CollectionModel, query: Descriptor, evaluation: QueryEvaluation, forest: TreeNode[], rollups: TreeRollup[]): RolledNode[] {
  const notes = new Map(model.notes.map((note) => [note.path, note]));
  const rows = new Map(evaluation.paths.map((path, index) => [path, evaluation.result.rows[index]!]));
  const fieldOf = (column: string) => {
    const projection = query.select.find((candidate) => candidate.as === column);
    return projection?.kind === "field" ? projection.field : undefined;
  };
  const own = (path: string, column: string): unknown => {
    if (rows.has(path)) return rows.get(path)![column];
    const field = fieldOf(column);
    return field === undefined
      ? null
      : (field
          .split(".")
          .reduce<unknown>(
            (value, name) => (value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined),
            notes.get(path)?.values,
          ) ?? null);
  };
  const done = (path: string, state: string) => {
    const field = fieldOf(state);
    const value = own(path, state);
    return field !== undefined && typeof value === "string" && notes.get(path)?.fields[field]?.states?.[value]?.done === true;
  };
  return rollUp(forest, rollups, own, done);
}
