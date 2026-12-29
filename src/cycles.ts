/**
 * Tarjan's strongly connected components of a directed graph. The loop keeps its own
 * stack, so a chain of thousands of notes cannot overflow the call stack.
 * https://doi.org/10.1137/0201010
 */
export function components(nodes: Iterable<string>, edges: (node: string) => readonly string[]): string[][] {
  const found: string[][] = [];
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const open: Array<{ node: string; targets: readonly string[]; next: number }> = [];
  const enter = (node: string) => {
    low.set(node, index.size);
    index.set(node, index.size);
    stack.push(node);
    onStack.add(node);
    open.push({ node, targets: edges(node), next: 0 });
  };
  for (const start of nodes) {
    if (index.has(start)) continue;
    enter(start);
    while (open.length) {
      const frame = open[open.length - 1]!;
      if (frame.next < frame.targets.length) {
        const target = frame.targets[frame.next++]!;
        if (!index.has(target)) enter(target);
        else if (onStack.has(target)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(target)!));
        continue;
      }
      open.pop();
      const parent = open[open.length - 1]?.node;
      if (parent !== undefined) low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const component = stack.splice(stack.lastIndexOf(frame.node));
      for (const member of component) onStack.delete(member);
      found.push(component);
    }
  }
  return found;
}

/** The nodes that can reach themselves, in the order of `nodes`. */
export function onCycle(nodes: readonly string[], edges: (node: string) => readonly string[]): string[] {
  const cyclic = new Set(
    components(nodes, edges)
      .filter((group) => group.length > 1 || edges(group[0]!).includes(group[0]!))
      .flat(),
  );
  return nodes.filter((node) => cyclic.has(node));
}

/** What a display shows in place of a value of YAML that is inside itself, behind an alias. */
export const INSIDE_ITSELF = "(this value holds itself)";

/** Whether a value of YAML is inside itself. Neither JSON nor a walk through its parts comes to an end there. */
export function holdsItself(value: unknown, open = new Set<unknown>(), done = new Set<unknown>()): boolean {
  if (value === null || typeof value !== "object" || done.has(value)) return false;
  if (open.has(value)) return true;
  open.add(value);
  const parts = value instanceof Map ? [...value].flat() : value instanceof Set ? [...value] : Object.values(value);
  if (parts.some((part) => holdsItself(part, open, done))) return true;
  open.delete(value);
  done.add(value);
  return false;
}

/**
 * Whether two values have equal parts: lists and objects with one prototype, the keys of an object in any
 * order, and every other value as it is. Where a value holds itself, the other one must do so at the same place.
 */
export function equalParts(left: unknown, right: unknown, around: Array<readonly [unknown, unknown]> = []): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  if (left instanceof Date) return Object.is(left.getTime(), (right as Date).getTime());
  if (left instanceof Uint8Array) return left.length === (right as Uint8Array).length && left.every((byte, index) => byte === (right as Uint8Array)[index]);
  const inside = around.find((pair) => pair[0] === left || pair[1] === right);
  if (inside) return inside[0] === left && inside[1] === right;
  const [own, other] = [left as Record<string, unknown>, right as Record<string, unknown>];
  const keys = Object.keys(own);
  if (keys.length !== Object.keys(other).length || (Array.isArray(left) && left.length !== other.length)) return false;
  around.push([left, right]);
  const equal = keys.every((key) => Object.hasOwn(other, key) && equalParts(own[key], other[key], around));
  around.pop();
  return equal;
}

/** Whether two values of YAML are equal, also when they hold themselves. The parts of a set and of a map have to be in one order. */
export const equalValues = (left: unknown, right: unknown): boolean => equalParts(inLists(left), inLists(right));
/** Sets and maps as lists: the comparison of those does not end when they hold themselves, and the one of lists does. */
function inLists(value: unknown, known = new Map<unknown, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (known.has(value)) return known.get(value);
  const list = Array.isArray(value) || value instanceof Map || value instanceof Set;
  if (!list && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return value;
  const result: Record<string, unknown> | unknown[] = list ? [value.constructor.name] : Object.create(null);
  known.set(value, result);
  if (Array.isArray(result)) for (const part of value as Iterable<unknown>) result.push(inLists(part, known));
  else for (const [key, part] of Object.entries(value)) result[key] = inLists(part, known);
  return result;
}

/** The value, with a text in each place where it is inside itself. */
export function withoutCycles(value: unknown, open: readonly unknown[] = []): unknown {
  if (value === null || typeof value !== "object") return value;
  if (open.includes(value)) return INSIDE_ITSELF;
  if (Array.isArray(value)) return value.map((part) => withoutCycles(part, [...open, value]));
  // A date and a set keep the form that JSON gives them.
  if (![null, Object.prototype].includes(Object.getPrototypeOf(value))) return value;
  return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, withoutCycles(part, [...open, value])]));
}
