import { Parser as MarkdownParser, type Node } from "commonmark";
import { Lexer, type Token } from "marked";
import { Parser as YamlParser, type CST } from "yaml";
import { InputError } from "./errors";

/*
 * The parsers of Markdown and YAML and the check of a schema call themselves for each level. Some
 * thousands of levels end their stack, and some hundreds can take them long. The limits are far
 * above what a person writes and far below what they can read. The checks here stop at the limit.
 */

/**
 * How many quotes and list items of a body can stand inside each other. It is higher than the other
 * limit, because one body above it stops the commands for the complete collection.
 */
export const MAX_BLOCKS = 500;
/** How many mappings and lists of YAML, or objects and lists of JSON, can stand inside each other. */
export const MAX_COLLECTIONS = 100;

/** Each quote or list item that is open on a line takes a sign at its start, and a tab can stand for two of them. */
const DEEP_LINE = new RegExp(`^[ \\t>*+\\-\\d.)]{${MAX_BLOCKS / 2}}`, "mu");

class TooDeep extends Error {}

/** Count the levels of the parser that finds the markers of regions: it calls itself for each quote and each list item. */
function countMarked(body: string): void {
  const lexer = new Lexer({ gfm: false });
  const read = lexer.blockTokens.bind(lexer) as (...given: unknown[]) => Token[];
  let level = -1;
  lexer.blockTokens = ((...given: unknown[]) => {
    if (++level > MAX_BLOCKS) throw new TooDeep();
    const tokens = read(...given);
    level--;
    return tokens;
  }) as typeof lexer.blockTokens;
  lexer.blockTokens(body.replace(/\r\n?/gu, "\n"));
}

/** Refuse a body that the Markdown parsers cannot read safely. Without its links, a move or a finding would be wrong. */
export function refuseDeepBody(path: string, body: string): void {
  if (!DEEP_LINE.test(body)) return;
  // Only the block parser itself knows what is a quote, a list, or code. It stops at the first level too much.
  const parser = new MarkdownParser() as MarkdownParser & { addChild(tag: string, offset: number): Node; processInlines(block: Node): void };
  if (typeof parser.addChild !== "function" || typeof parser.processInlines !== "function") throw new Error("Unsupported CommonMark block-parser API");
  const levels = new WeakMap<Node, number>();
  const addChild = parser.addChild;
  parser.addChild = (tag, offset) => {
    const node = addChild.call(parser, tag, offset);
    const level = (levels.get(node.parent!) ?? 0) + (tag === "block_quote" || tag === "item" ? 1 : 0);
    if (level > MAX_BLOCKS) throw new TooDeep();
    levels.set(node, level);
    return node;
  };
  parser.processInlines = () => {};
  try {
    parser.parse(body);
    // The two parsers do not agree on every text, as on a list after a link definition. This one reads only a body with markers.
    if (/typedmark:(?:expansion|template-region)/u.test(body)) countMarked(body);
  } catch (error) {
    if (!(error instanceof TooDeep)) throw error;
    const message = `${path} cannot be read: its body has more than ${MAX_BLOCKS} quotes and list items inside each other`;
    throw new InputError(message, { paths: [path] });
  }
}

/** Why a YAML text cannot be read safely, or undefined. `around` is the number of collections that it is put into. */
export function deepYaml(text: string, around = 0): string | undefined {
  const most = MAX_COLLECTIONS - around;
  // A level takes a bracket, or a column at the start of a line, where a list can stand in the column of its key.
  if ((text.match(/[[{]/gu)?.length ?? 0) <= most / 2 && !new RegExp(`^[ \\t?:-]{${Math.max(1, Math.floor(most / 4))}}`, "mu").test(text)) return undefined;
  for (const document of new YamlParser().parse(text)) {
    const open: Array<{ token: CST.Token | null | undefined; level: number }> = [{ token: document, level: 0 }];
    for (let next = open.pop(); next; next = open.pop()) {
      const { token, level } = next;
      if (!token) continue;
      if (token.type === "document") open.push({ token: token.value, level });
      if (!("items" in token)) continue;
      if (level >= most) return `more than ${MAX_COLLECTIONS} mappings and lists are inside each other`;
      for (const { key, value } of token.items as CST.CollectionItem[]) open.push({ token: key, level: level + 1 }, { token: value, level: level + 1 });
    }
  }
  return undefined;
}

/** Why the data of a JSON text cannot be checked safely, or undefined. */
export function deepJson(data: unknown): string | undefined {
  const open = [{ value: data, level: 0 }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { value, level } = next;
    if (value === null || typeof value !== "object") continue;
    if (level === MAX_COLLECTIONS) return `more than ${MAX_COLLECTIONS} objects and lists are inside each other`;
    for (const part of Object.values(value)) open.push({ value: part, level: level + 1 });
  }
  return undefined;
}
