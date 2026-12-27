import { parseBodyRegions } from "./body-regions";
import { extractHeadings, locateBodyBlocks } from "./markdown-headings";
import { regionDigest } from "./template-drift";

const same = (one: string, other: string) => one.normalize("NFC") === other.normalize("NFC");
/** The line ending that a text uses first. */
export const eolOf = (text: string) => /\r\n|\r|\n/u.exec(text)?.[0] ?? "\n";

/**
 * The body of a new note with the headings that its type asks for (ER-29): each required H2
 * that the template lacks, with an empty section, and the title as H1 when there is no H1.
 */
export function withHeadings(body: string, headings: { required_h2?: string[]; require_h1_title?: boolean }, title: unknown): string {
  const required = headings.required_h2 ?? [];
  let next = body;
  for (const [index, heading] of required.entries()) {
    const present = extractHeadings(next).some(({ depth, text }) => depth === 2 && same(text, heading));
    if (!present) next = withH2(next, heading, required.slice(index + 1));
  }
  const lacksTitle = headings.require_h1_title === true && typeof title === "string" && !extractHeadings(next).some(({ depth }) => depth === 1);
  if (!lacksTitle) return next;
  const eol = eolOf(next);
  // Markdown takes a `#` at the end of a heading away, unless one more follows it.
  const plain = `# ${title}`;
  const heading = [plain, `${plain} #`].find((line) => same(extractHeadings(line)[0]?.text ?? "", title)) ?? plain;
  // A template often starts with an empty line, and that one stays the first.
  return /^[\r\n]/u.test(next) ? `${eol}${heading}${eol}${next}` : `${heading}${eol}${next ? eol : ""}${next}`;
}

/** Put an H2 before the first one of `later` in the body, or before the region that holds that one, else at the end (ER-41). */
function withH2(body: string, heading: string, later: readonly string[]): string {
  const eol = eolOf(body);
  const lines = body.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
  const next = locateBodyBlocks(body).find(({ kind, depth, text }) => kind === "heading" && depth === 2 && later.some((other) => same(other, text!)));
  const regions = (["expansion", "template-region"] as const).flatMap((kind) => parseBodyRegions(body, kind).ranges);
  const start = next === undefined ? lines.length : next.startLine - 1;
  const place = Math.min(start, ...regions.filter(({ line, endLine }) => line < start && start < endLine).map(({ line }) => line));
  const above = lines.slice(0, place).join("");
  const open = above !== "" && !/[\r\n]$/u.test(above) ? eol : "";
  const gap = above.trim() !== "" && lines[place - 1]!.trim() !== "" ? eol : "";
  const below = lines.slice(place).join("");
  return `${above}${open}${gap}## ${heading}${eol}${below ? eol : ""}${below}`;
}

/** The receipts of the tracked regions that a new note takes over from its template (RHT-201, RHT-202). */
export function regionReceipts(body: string): Record<string, { baseline: string }> | undefined {
  const { regions } = parseBodyRegions(body, "template-region");
  if (!regions.length) return undefined;
  return Object.fromEntries(regions.map(({ descriptor, region }) => [(descriptor as { id: string }).id, { baseline: regionDigest(region) }]));
}
