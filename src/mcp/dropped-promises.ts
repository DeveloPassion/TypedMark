import { parse, type AnyNode, type Expression } from "acorn";

/*
 * QuickJS has no way to ask for a promise that failed and that nobody waited for, so a write in
 * `notes.forEach(async ...)` could fail without a word. This puts a function around each expression
 * whose value the code drops, and the sandbox looks at the promises that come out of them. The
 * answer names the first that failed, beside the result, because the code can still wait for it
 * later. No line of the code moves.
 */

/** The name of that function in the code. It takes the dropped value, and `each` takes the callback of a forEach. */
export const DROPPED = "__dropped";

/** Whether the value comes from a call. The one of an assignment has a name, so the code can still wait for it. */
function isCall(node: Expression): boolean {
  if (node.type === "ChainExpression") return isCall(node.expression);
  if (node.type === "LogicalExpression") return isCall(node.right);
  if (node.type === "ConditionalExpression") return isCall(node.consequent) || isCall(node.alternate);
  if (node.type === "SequenceExpression") return isCall(node.expressions.at(-1)!);
  return node.type === "CallExpression" || node.type === "NewExpression";
}
const isNode = (value: unknown): value is AnyNode => value !== null && typeof value === "object" && typeof (value as AnyNode).type === "string";

/** The code with these functions. A code that does not parse comes back as it is, so that QuickJS says what is wrong with it. */
export function withDropped(code: string): string {
  const inserts: Array<{ at: number; text: string; order: number }> = [];
  const wrap = (from: number, to: number, name: string, end = "") => {
    // At one place, the ends come before the starts, and an outer start comes before an inner one.
    inserts.push({ at: from, text: `${name}((`, order: 1 });
    return () => inserts.push({ at: to, text: `))${end}`, order: 0 });
  };
  const visit = (node: AnyNode): void => {
    const closing: Array<() => void> = [];
    if (node.type === "ExpressionStatement" && isCall(node.expression)) {
      // Without its own semicolon, the statement could go on in the next line.
      const own = code[node.end - 1] === ";";
      closing.push(wrap(node.start, own ? node.end - 1 : node.end, DROPPED, own ? "" : ";"));
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
      const { property } = node.callee;
      const [callback] = node.arguments;
      if (property.type === "Identifier" && property.name === "forEach" && callback && callback.type !== "SpreadElement") {
        closing.push(wrap(callback.start, callback.end, `${DROPPED}.each`));
        if (callback.type === "ArrowFunctionExpression" && !callback.async && callback.body.type !== "BlockStatement" && isCall(callback.body))
          closing.push(wrap(callback.body.start, callback.body.end, DROPPED));
      }
    }
    for (const value of Object.values(node)) for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child);
    for (const close of closing.reverse()) close();
  };
  try {
    const program = parse(code, { ecmaVersion: "latest", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
    for (const statement of program.body) visit(statement);
  } catch {
    // Also when it is nested deeper than the stack of this process.
    return code;
  }
  inserts.sort((left, right) => left.at - right.at || left.order - right.order);
  let [text, at] = ["", 0];
  for (const insert of inserts) {
    text += code.slice(at, insert.at) + insert.text;
    at = insert.at;
  }
  return text + code.slice(at);
}
