import { Parser } from "commonmark";
import { lineStart, parseBodyRegions } from "./body-regions";
import { isUtf8, textOf } from "./bytes";
import { digest } from "./digest";
import { bodyStart, type EditIssue, type EditPlan, type EditRequest, hasFrontmatter, planAsked } from "./edits";
import { expansionLinksOf, keptExpansionLinksOf } from "./expansion-links";
import { BLOCK_INFO } from "./first-type";
import { type BodyOutline, extractHeadings, outlineOf } from "./markdown-headings";
import type { MaterializationRuntime } from "./materialization";
import { logicalPath } from "./names";
import { inspectBodyLinks } from "./note-links";
import type { Reading } from "./reading";
import { eolOf } from "./starter-body";

export interface CaptureRequest {
  path: string;
  /** Markdown. Empty lines around it are left out. */
  text: string;
  /** The heading that the text goes under: `Log` for an H2, or `### Log` with the signs of another level. Without it, the `capture_h2` of the type (RHT-303). */
  heading?: string;
  /** Add the heading at the end of the body when the note has none and its type does not name it (ER-42). */
  addHeading?: boolean;
  /** The digest of the bytes of the note that the caller saw. Another text is refused. */
  digest?: string;
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}

/** The parts of a type that say which headings a note can have. */
interface HeadingRules {
  required_h2?: string[];
  optional_h2?: string[];
  allow_other_h2?: boolean;
  capture_h2?: string;
}
interface Target {
  depth: number;
  text: string;
}
/** A place in a body with what goes there. */
type Added = NonNullable<EditRequest["inBody"]>;

class Refusal extends Error {
  constructor(
    readonly rule_id: string,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (rule: string, message: string): never => {
  throw new Refusal(rule, message);
};
const same = (one: string, other: string) => one.normalize("NFC") === other.normalize("NFC");
const isBlank = (line: string | undefined) => line === undefined || /^[ \t]*$/u.test(line);
const linesOf = (text: string) => text.split(/\r\n|\r|\n/u);

/**
 * Plan to add text at the end of what stands directly under a heading (ER-40 to ER-46). It is an edit of the note, so the time of the write, the
 * derived values and the expansions follow. The plan has a reason instead when the text would not stand there as its caller wrote it, or when a
 * heading, a link, or a marker of the body would be read in another way.
 */
export function planCapture(reading: Reading, { path, text, heading, addHeading, digest: seen, runtime }: CaptureRequest): EditPlan {
  let found: string | undefined;
  const plan = planAsked(reading, (model, disk): EditRequest | EditIssue => {
    const own = logicalPath(path, reading);
    if (!model.documents.some((document) => document.path === own)) return { rule: "ER-14", message: `${path} is not a note in the collection` };
    const bytes = reading.files.read(disk.of(own));
    const now = digest(bytes);
    if (seen !== undefined && now !== seen) return { rule: "ER-14", message: `${path} changed since it was read. Read it again` };
    found = now;
    if (!isUtf8(bytes)) return { rule: "ER-14", message: `${path} is not valid UTF-8, so its text cannot be written again` };
    const type = model.notes.find((note) => note.path === own)?.noteType;
    const isBroken = type !== undefined && model.schemaIssues?.has(type) === true;
    const rules = type === undefined || isBroken ? undefined : (model.schemas.get(type)?.headings as HeadingRules | undefined);
    try {
      const whole = textOf(bytes);
      const target = targetOf(heading, rules, type);
      const added = addition(whole, text, target, { rules: rules ?? {}, type, isBroken, addHeading: addHeading === true });
      return { path, runtime, inBody: { ...added, strict: true } };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { rule: error.rule_id, message: `${path}: ${error.message}` };
    }
  });
  return found === undefined ? plan : { ...plan, digest: found };
}

function targetOf(heading: string | undefined, rules: HeadingRules | undefined, type: string | undefined): Target {
  if (heading === undefined) {
    const text = rules?.capture_h2;
    if (text !== undefined) return { depth: 2, text };
    return refuse(
      "RHT-303",
      `${type === undefined ? "the note has no type" : `the type ${type} has no capture_h2`}, so give the heading that the text goes under`,
    );
  }
  const [, signs, text] = /^(?:(#{1,6})(?:[ \t]+|$))?(.*)$/su.exec(heading.trim())!;
  const target = { depth: signs?.length ?? 2, text: text!.trim() };
  if (!target.text || /[\r\n]/u.test(target.text)) refuse("ER-40", "a heading is one line of text");
  return target;
}

interface Asked {
  rules: HeadingRules;
  type?: string;
  /** Nobody can say which headings the type names. */
  isBroken: boolean;
  addHeading: boolean;
}
function addition(whole: string, given: string, target: Target, asked: Asked): Added {
  const text = contentOf(given, target);
  const start = bodyStart(whole);
  const body = whole.slice(start);
  const eol = eolOf(whole);
  const lines = linesOf(body);
  const outline = outlineOf(body);
  const ranges = (["expansion", "template-region"] as const).flatMap((kind) => parseBodyRegions(body, kind).ranges.map((range) => ({ ...range, kind })));
  /** The line of a heading, or the one of the start marker when a region below `above` holds it. Lines count from 0. */
  const edge = (line: number, above: number) =>
    Math.min(line, ...ranges.filter((range) => above < range.line && range.line < line && line < range.endLine).map((range) => range.line));
  const found = outline.headings.findIndex(({ depth, text: own }) => depth === target.depth && same(own, target.text));
  const isNew = found < 0;
  const own = outline.headings[found];
  /** The number of the line in the file, for a line of the body that is counted from 1. */
  const inFile = (line: number) => linesOf(whole.slice(0, start)).length - 1 + line;
  if (own?.isInside) refuseContained(own, outline, inFile);
  let bound: number;
  if (own) {
    const next = outline.headings[found + 1];
    bound = next ? edge(next.startLine - 1, own.endLine - 1) : lines.length;
  } else {
    const later = laterHeadings(target, asked);
    const next = outline.headings.find(({ depth, text: other }) => depth === 2 && later.some((declared) => same(declared, other)));
    bound = next ? edge(next.startLine - 1, -1) : lines.length;
  }
  const first = own ? own.endLine - 1 : -1;
  /** The last line that the text follows, or -1 for the start of the body. */
  let last = bound - 1;
  while (last > first && isBlank(lines[last])) last--;
  refuseInside(last, lines, outline, ranges, inFile(0));
  refuseBehindPreserved(last, text, outline);
  const footnotes = footnotesIn(body);
  for (const [name, label] of footnotesIn(text.join("\n")))
    if (footnotes.has(name)) refuse("ER-45", `the body has the footnote ${label} already, and a second one can take its place`);

  // Text and headings go in with the line ending of the note. A last line without one gets it, and the added text has none then.
  const isOpen = last === lines.length - 1;
  const place = isOpen ? body.length : last < 0 ? 0 : lineStart(body, last + 1);
  const title = isNew ? [headingLine(target), ""] : [];
  const isFollowed = last + 1 < lines.length && bound === last + 1;
  // At the start of a file that ends with its closing delimiter, the body needs a line of its own.
  const ownLine = last < 0 && start > 0 && !/[\r\n\uFEFF]$/u.test(whole.slice(0, start)) ? eol : "";
  const wrap = (gap: boolean): { added: Added; from: number; to: number } => {
    const parts = [...(gap ? [""] : []), ...title, ...text, ...(isFollowed ? [""] : [])];
    const content = isOpen && last >= 0 ? eol + parts.join(eol) : `${ownLine}${parts.join(eol)}${eol}`;
    const from = last + 1 + (gap || ownLine ? 1 : 0);
    return { added: { start: place, end: place, text: content }, from, to: from + title.length + text.length - 1 };
  };
  const joined = last >= 0 && !isNew ? wrap(false) : undefined;
  const isItem = joined !== undefined && continuesList(body, joined.added, joined.from, last);
  const { added, from, to } = isItem ? joined! : wrap(last >= 0);
  refuseChanged(whole, body, added, { from, to, lines: text, title: isNew ? [target] : [], isItem, ownLine: ownLine.length, last });
  return added;
}

/** The lines of the text without the empty ones around it. */
function contentOf(given: string, target: Target): string[] {
  const lines = linesOf(given);
  while (lines.length && isBlank(lines[0])) lines.shift();
  while (lines.length && isBlank(lines.at(-1))) lines.pop();
  if (!lines.length) refuse("ER-40", "there is no text to add");
  // A half of a character has no bytes of its own.
  if (/\p{Cs}/u.test(given) || given.includes("\0")) refuse("ER-44", "the text has a character that a file cannot keep");
  const higher = extractHeadings(lines.join("\n")).find(({ depth }) => depth <= target.depth);
  if (higher)
    refuse(
      "ER-45",
      `the text has the heading ${"#".repeat(higher.depth)} ${higher.text}, which must be deeper than ${"#".repeat(target.depth)} ${target.text}`,
    );
  for (const kind of ["expansion", "template-region"] as const)
    if (parseBodyRegions(lines.join("\n"), kind).failures.some(({ rule }) => UNMATCHED.has(rule)))
      refuse("ER-45", `the text has a marker of ${kind === "expansion" ? "an expansion" : "a template region"} without its other one`);
  return lines;
}
/** The footnotes that a body defines outside of its code blocks, each by its name in lower case. */
function footnotesIn(body: string): Map<string, string> {
  const code = outlineOf(body).blocks.filter(({ type }) => type === "code_block");
  return new Map(
    linesOf(body).flatMap((line, index) => {
      const label = /^(?:[ \t>*+-]|\d{1,9}[.)])*(\[\^[^\]]+\]):/u.exec(line)?.[1];
      const isCode = code.some(({ startLine, endLine }) => startLine <= index + 1 && index + 1 <= endLine);
      return label === undefined || isCode ? [] : [[label.normalize("NFC").toLowerCase(), label] as const];
    }),
  );
}
/** A start marker without an end, and an end marker without a start. */
const UNMATCHED = new Set(["RHT-101", "RHT-102", "RHT-187", "RHT-188"]);

/** The headings that a new one goes in front of, or the reason against a new one (ER-41, ER-42). */
function laterHeadings(target: Target, { rules, type, isBroken, addHeading }: Asked): readonly string[] {
  const shown = `${"#".repeat(target.depth)} ${target.text}`;
  if (isBroken) refuse("ER-42", `the body has no heading ${shown}, and the type ${type} has errors, so nobody can say whether it can have one`);
  if (target.depth === 2)
    for (const list of [rules.required_h2 ?? [], rules.optional_h2 ?? []]) {
      const index = list.findIndex((declared) => same(declared, target.text));
      if (index >= 0) return list.slice(index + 1);
    }
  if (target.depth === 2 && rules.allow_other_h2 === false) refuse("ER-42", `the body has no heading ${shown}, and the type ${type} permits no other H2`);
  if (!addHeading) refuse("ER-42", `the body has no heading ${shown}, and its type does not name it. Ask for the new heading, or give another one`);
  return [];
}

/** The line of a new heading. Markdown takes a `#` at its end away, unless one more follows it. */
function headingLine({ depth, text }: Target): string {
  const plain = `${"#".repeat(depth)} ${text}`;
  const line = [plain, `${plain} #`].find((candidate) => {
    const [own, ...more] = extractHeadings(candidate);
    return own?.depth === depth && own.text === text && !more.length;
  });
  return line ?? refuse("ER-42", `${text} cannot be the text of a heading`);
}

/** A quote or a list item keeps what its author put there, and the text would stand behind it (ER-40). */
function refuseContained(own: BodyOutline["headings"][number], { headings, blocks }: BodyOutline, inFile: (line: number) => number): never {
  const block = blocks.find(({ startLine, endLine }) => startLine <= own.startLine && own.startLine <= endLine)!;
  const other = headings.find(({ depth, text, isInside }) => !isInside && depth === own.depth && same(text, own.text));
  const first = `the first heading ${"#".repeat(own.depth)} ${own.text} is in the ${kindOf(block.type)} that starts on line ${inFile(block.startLine)}`;
  return refuse(
    "ER-40",
    `${first}, ${other ? `and not the one on line ${inFile(other.startLine)}` : "and the text would stand outside of it"}. Give another heading`,
  );
}

/** A change of type looks for its block as the last fenced code block of the body, and a note has one (RT-13). */
function refuseBehindPreserved(last: number, text: readonly string[], { blocks, fences }: BodyOutline): void {
  const added = outlineOf(text.join("\n")).fences;
  const kept = added.filter((info) => info === BLOCK_INFO).length;
  if (kept && kept + fences.filter((info) => info === BLOCK_INFO).length > 1)
    refuse("ER-46", "the text has a block that keeps what a change of type left over, and the note can have only one");
  if (added.length && blocks.some(({ info, startLine }) => info === BLOCK_INFO && startLine - 1 <= last))
    refuse("ER-46", "the text has a code block and would stand behind the block that keeps what a change of type left over, which must be the last code block");
}

/** The places between two lines of one block, where nobody can add text without a change of that block (ER-46, ER-45). */
function refuseInside(
  last: number,
  lines: readonly string[],
  { blocks }: BodyOutline,
  ranges: ReadonlyArray<{ kind: string; line: number; endLine: number }>,
  /** How many lines the file has above the body. */
  above: number,
): void {
  const region = ranges.find(({ line, endLine }) => line <= last && last < endLine);
  if (region)
    refuse("ER-46", `the text would be in the ${region.kind === "expansion" ? "expansion" : "template region"} that starts on line ${above + region.line + 1}`);
  const block = blocks.find(({ startLine, endLine }) => {
    let end = endLine - 1;
    while (end > startLine - 1 && isBlank(lines[end])) end--;
    return startLine - 1 <= last && last < end;
  });
  if (!block) return;
  if (block.info === BLOCK_INFO) refuse("ER-46", "the text would be in the block that keeps what a change of type left over");
  refuse("ER-45", `the text would split the ${kindOf(block.type)} that starts on line ${above + block.startLine}`);
}
const kindOf = (type: string) => ({ block_quote: "quote", list: "list", code_block: "code block", html_block: "HTML block" })[type] ?? "block";

/** Whether the first line of the text is an item of the list that ends directly above it (ER-43). */
function continuesList(body: string, { start, text }: Added, line: number, last: number): boolean {
  const before = outlineOf(body).blocks.find((block) => block.type === "list" && block.startLine - 1 <= last && last <= block.endLine - 1);
  if (!before) return false;
  const now = outlineOf(body.slice(0, start) + text + body.slice(start)).blocks.find(({ startLine }) => startLine === before.startLine);
  return now?.type === "list" && now.items!.includes(line + 1);
}

interface Place {
  /** The first and the last added line, from 0, without the empty lines around them. */
  from: number;
  to: number;
  lines: readonly string[];
  /** The added heading. */
  title: readonly Target[];
  isItem: boolean;
  /** The length of the line end that closes the frontmatter now. */
  ownLine: number;
  /** The last line of the body above the text. */
  last: number;
}
/** Compare the body before and after: the added text stands by itself, and everything else is read as before (ER-45). */
function refuseChanged(whole: string, body: string, { start, text }: Added, { from, to, lines, title, isItem, ownLine, last: lastAbove }: Place): void {
  const next = body.slice(0, start) + text + body.slice(start);
  const front = whole.slice(0, whole.length - body.length);
  const other = (what: string): never => refuse("ER-45", `${what} of the body would not be read as before`);
  if (hasFrontmatter(front + next) !== hasFrontmatter(whole) || bodyStart(front + next) !== front.length + ownLine) other("the start");
  const { headings, blocks } = outlineOf(next);
  for (const { type, startLine, endLine, info } of blocks) {
    const [first, last] = [startLine - 1, endLine - 1];
    if (first < from && from <= last && !isItem)
      refuse(
        info === BLOCK_INFO ? "ER-46" : "ER-45",
        `the text would be a part of the ${kindOf(type)} that starts on line ${linesOf(front).length - 1 + startLine}${type === "list" ? ". Start it as an item of that list, or without spaces" : " and has no end"}`,
      );
    if (first <= to && linesOf(next).findLastIndex((line, index) => index <= last && !isBlank(line)) > to)
      refuse("ER-45", `the text ends in ${type === "html_block" ? "an" : "a"} ${kindOf(type)} that would go on in the text below it`);
  }
  const before = outlineOf(body).headings;
  const above = before.filter(({ startLine }) => startLine - 1 <= lastAbove).length;
  const names = (list: readonly Target[]) => JSON.stringify(list.map(({ depth, text }) => [depth, text]));
  const expected = [...before.slice(0, above), ...title, ...extractHeadings(lines.join("\n")), ...before.slice(above)];
  if (names(headings) !== names(expected)) other("a heading");

  // Everything in front of the place keeps its offset, and everything behind it moves by the length of the text.
  const end = start + text.length;
  const isKept = (partsOf: (own: string) => Part[]) => {
    const now = partsOf(next).flatMap(({ at, ...part }) => (at < start ? [{ at, ...part }] : at >= end ? [{ at: at - text.length, ...part }] : []));
    return JSON.stringify(now) === JSON.stringify(partsOf(body).map(({ at, ...part }) => ({ at, ...part })));
  };
  if (!isKept(linksIn) || !isKept(shownLinksIn)) other("a link");
  if (!isKept(regionsIn) || !isKept(markerLinksIn)) other("a marker");
  // These have no place, but an old one can only be missing when the text changed how it is read.
  const kept = (own: string) => keptExpansionLinksOf({ stored: {}, body: own }).length;
  if (kept(next) < kept(body)) other("a marker");
}

/** A part of a body with what it says, and its place. */
interface Part {
  at: number;
  [key: string]: unknown;
}
const linksIn = (body: string): Part[] => {
  const { links, failures } = inspectBodyLinks(body);
  return [
    ...links.map(({ source, ...link }) => ({ ...link, raw: source.raw, at: source.start })),
    ...failures.map(({ source }) => ({ raw: source.raw, at: source.start })),
  ];
};
/**
 * What each link opens for a program that shows Markdown. A definition in one place of a body is for all of it. `[^1]` is a footnote for the
 * programs that know it, and a text for the others, so a footnote with one word defines another name here.
 */
const shownLinksIn = (body: string): Part[] => {
  const links: Part[] = [];
  const walker = new Parser().parse(body.replace(/^((?:[ \t>*+-]|\d{1,9}[.)])*\[)\^(?=[^\]\r\n]+\]:)/gmu, "$1\uE000")).walker();
  let line = 1;
  for (let event = walker.next(); event; event = walker.next()) {
    const { node, entering } = event;
    if (!entering) continue;
    if (node.sourcepos) line = node.sourcepos[0][0];
    if (node.type === "link" || node.type === "image") links.push({ opens: node.destination, title: node.title, at: lineStart(body, line - 1) });
  }
  return links;
};
const regionsIn = (body: string): Part[] =>
  (["expansion", "template-region"] as const).flatMap((kind) =>
    parseBodyRegions(body, kind).ranges.map(({ line, endLine }) => ({ kind, text: linesOf(body).slice(line, endLine + 1), at: lineStart(body, line) })),
  );
const markerLinksIn = (body: string): Part[] => expansionLinksOf({ stored: {}, body }).map(({ raw, start }) => ({ raw, at: start }));
