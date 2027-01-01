import { Parser, type Node } from "commonmark";

export interface MarkdownBlockSource {
  kind: "inline" | "html";
  text: string;
  /** UTF-16 offsets into the caller's body; -1 denotes a synthetic newline. */
  offsets: number[];
}

type SourceNode = Node & { _string_content?: string | null };
type SourceParser = Parser & {
  addLine(): void;
  processInlines(block: Node): void;
  inlineParser: { parseReference(content: string, references: object): number };
  tip: SourceNode;
  currentLine: string;
  lineNumber: number;
  offset: number;
  column: number;
  partiallyConsumedTab: boolean;
};
interface CapturedSource {
  node: SourceNode;
  chunks: string[];
  length: number;
  offsets: number[];
}
/** The label of a link definition with its colon. */
const LABEL = /^\[(?:[^\\[\]]|\\.)*\]:/su;

/** Capture source positions while CommonMark removes block-container prefixes. */
export function markdownBlockSources(body: string): MarkdownBlockSource[] {
  const lines: Array<{ start: number; text: string }> = [];
  let start = 0;
  for (const ending of body.matchAll(/\r\n|\r|\n/g)) {
    lines.push({ start, text: body.slice(start, ending.index) });
    start = ending.index + ending[0].length;
  }
  lines.push({ start, text: body.slice(start) });

  const parser = new Parser() as SourceParser;
  if (typeof parser.addLine !== "function" || typeof parser.processInlines !== "function" || typeof parser.inlineParser?.parseReference !== "function") {
    throw new Error("CommonMark block-source capture is unavailable");
  }
  // Setext replacement retains the same sourcepos array. Keying by that object
  // also survives the parser's later removal of reference-definition prefixes.
  // https://github.com/commonmark/commonmark.js/blob/0.31.2/lib/blocks.js
  const captured = new Map<object, CapturedSource>();
  /** The link definitions that the parser took away from the start of a paragraph. */
  const definitions: Array<Pick<MarkdownBlockSource, "text" | "offsets">> = [];
  const addLine = parser.addLine;
  parser.addLine = () => {
    const node = parser.tip;
    if (node.type !== "paragraph" && node.type !== "html_block") {
      addLine.call(parser);
      return;
    }
    const line = lines[parser.lineNumber - 1];
    const before = node._string_content?.length;
    const offset = parser.offset;
    const padding = parser.partiallyConsumedTab ? 4 - (parser.column % 4) : 0;
    if (!line || before === undefined || line.text.length !== parser.currentLine.length) {
      throw new Error("CommonMark line-source capture changed");
    }
    const record = captured.get(node.sourcepos) ?? { node, chunks: [], length: 0, offsets: [] };
    // A setext candidate may remove leading reference definitions and then
    // continue this same paragraph when no heading content remains.
    if (record.length !== before) {
      const previous = record.chunks.join("");
      const shift = record.length - before;
      if (shift < 0 || previous.slice(shift) !== node._string_content) {
        throw new Error("CommonMark block-source prefix removal changed");
      }
      definitions.push({ text: previous.slice(0, shift), offsets: record.offsets.slice(0, shift) });
      record.chunks = before ? [previous.slice(shift)] : [];
      record.offsets = record.offsets.slice(shift);
      record.length = before;
    }
    if (padding && line.text[offset] !== "\t") {
      throw new Error("CommonMark block-source append changed");
    }
    addLine.call(parser);
    const chunk = " ".repeat(padding) + parser.currentLine.slice(parser.offset) + "\n";
    if (node._string_content?.length !== before + chunk.length || !node._string_content.endsWith(chunk)) {
      throw new Error("CommonMark block-source append changed");
    }
    for (let index = 0; index < padding; index++) record.offsets.push(line.start + offset);
    for (let index = parser.offset; index < line.text.length; index++) record.offsets.push(line.start + index);
    const newline = line.start + line.text.length;
    record.offsets.push(newline < body.length ? newline : -1);
    record.chunks.push(chunk);
    record.length += chunk.length;
    captured.set(node.sourcepos, record);
  };
  // Inline parsing discards _string_content and normalizes some label escapes.
  // Link extraction consumes the retained block source independently.
  parser.processInlines = () => {};
  const walker = parser.parse(body).walker();
  for (const { node, chunks, length, offsets } of captured.values()) {
    const removed = node.type === "paragraph" ? length - (node._string_content?.length ?? length) : 0;
    if (removed > 0) definitions.push({ text: chunks.join("").slice(0, removed), offsets: offsets.slice(0, removed) });
  }
  const blocks: MarkdownBlockSource[] = [];
  for (let event = walker.next(); event; event = walker.next()) {
    if (!event.entering || !["paragraph", "heading", "html_block"].includes(event.node.type)) continue;
    const node = event.node as SourceNode;
    const html = node.type === "html_block";
    const content = html ? node.literal : node._string_content;
    if (typeof content !== "string") throw new Error("CommonMark block source is unavailable");
    if (!content) continue;
    const record = captured.get(node.sourcepos);
    let offsets: number[];
    if (record) {
      const appended = record.chunks.join("");
      // HTML finalization removes its last newline; paragraph/setext handling
      // can remove leading reference definitions, but not arbitrary interiors.
      const shift = html ? 0 : appended.length - content.length;
      if (shift < 0 || appended.slice(shift, shift + content.length) !== content) {
        throw new Error("CommonMark block-source finalization changed");
      }
      offsets = record.offsets.slice(shift, shift + content.length);
    } else {
      // ATX headings set their content directly instead of calling addLine.
      const line = lines[node.sourcepos[0][0] - 1];
      const column = node.sourcepos[0][1] - 1;
      const normalized = line?.text.replaceAll("\0", "\uFFFD");
      const marker = normalized?.slice(column).match(/^#{1,6}(?:[ \t]+|$)/u);
      const begin = column + (marker?.[0].length ?? 0);
      if (node.type !== "heading" || !line || !marker || normalized?.slice(begin, begin + content.length) !== content) {
        throw new Error("CommonMark heading-source capture changed");
      }
      offsets = Array.from({ length: content.length }, (_, index) => line.start + begin + index);
    }
    blocks.push(html ? { kind: "html", text: restored(content, offsets, body), offsets } : trimmed(content, offsets, body));
  }
  const texts = definitions.flatMap(({ text, offsets }) => definitionTexts(parser, text, offsets, body));
  if (!texts.length) return blocks;
  return [...blocks, ...texts].filter(({ text }) => text).sort((one, other) => one.offsets[0]! - other.offsets[0]!);
}

/**
 * What follows the colon of each link definition. CommonMark keeps no text of a definition, and a footnote such as
 * `[^1]: [[Note]]` is one. That text is in the body and outside code, so its links count (NL-34).
 */
function definitionTexts(parser: SourceParser, text: string, offsets: number[], body: string): MarkdownBlockSource[] {
  const found: MarkdownBlockSource[] = [];
  // A definition with a path or an address has no link in one of the forms of NL-1.
  if (!/\[\[|\]\(/u.test(text)) return found;
  for (let start = 0; start < text.length; ) {
    const rest = text.slice(start);
    const length = parser.inlineParser.parseReference(rest, {});
    const label = LABEL.exec(rest.slice(0, length))?.[0].length;
    if (label === undefined) throw new Error("CommonMark link-definition capture changed");
    found.push(trimmed(rest.slice(label, length), offsets.slice(start + label, start + length), body));
    start += length;
  }
  return found;
}

/** The text of an inline block without the white space around it. */
function trimmed(content: string, offsets: number[], body: string): MarkdownBlockSource {
  const leading = content.length - content.trimStart().length;
  const text = content.trim();
  const own = offsets.slice(leading, leading + text.length);
  return { kind: "inline", text: restored(text, own, body), offsets: own };
}

// FND-94 selects block structure. Keep original link characters for NL-8's
// shared direct/body parser instead of coercing an authored NUL to U+FFFD.
const restored = (text: string, offsets: readonly number[], body: string): string =>
  text.replace(/\uFFFD/gu, (character, index: number) => (body[offsets[index]!] === "\0" ? "\0" : character));
