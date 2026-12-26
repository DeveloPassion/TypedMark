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
