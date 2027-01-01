import { expect, test } from "bun:test";
import { parseBodyRegions } from "../src/body-regions";
import { planCapture } from "../src/capture";
import { bodyStart } from "../src/edits";
import { expansionLinksOf } from "../src/expansion-links";
import { extractHeadings } from "../src/markdown-headings";
import { inspectBodyLinks } from "../src/note-links";
import { taskItems } from "../src/task-items";
import { config, Moving, NOW, schema } from "./moves-fixture";
import { random } from "./vault-fixture";

const runtime = { instant: () => NOW, uuid: () => "" };
const region = (lines: string, mode = "once") =>
  `<!-- typedmark:expansion {"id":"ID","mode":"${mode}","state":"materialized","source":{"kind":"note_field","note":"[[A]]","field":"title"},"render":{"item":"\${value}"}} -->\n${lines}\n<!-- /typedmark:expansion -->`;
/** Blocks that a note can have, also some that have no end. */
const BLOCKS = [
  "Text with [[A]] and [b](B.md).",
  "Two\nlines",
  "- one\n- two",
  "- [ ] task\n  - [x] deep [[B]]",
  "* star",
  "1. first\n2. second",
  "- loose\n\n- items",
  "- item\n\n  paragraph",
  "> quote\n> more",
  "> ### Quoted\n> text",
  "- ### In an item",
  "```\ncode [[A]]\n## no heading\n```",
  "    indented code",
  "<!-- a note -->",
  "<div>\nhtml\n</div>",
  "| a | b |\n| - | - |\n| [[A]] | 2 |",
  "---",
  "[ref]: A.md",
  "See [ref] and [other].",
  "A note[^1] and[^2].",
  "[^1]: [[A]]",
  "### Deeper",
  "## Log",
  "## Notes",
  "## Other ##",
  "Setext\n---",
  "# Top",
  "```typedmark-preserved\nold: 1\n```",
  "\t",
];
const RARE = ["```\nopen", "<!-- open", "<pre>\nopen", "~~~\nopen", '<!-- typedmark:expansion {"id":"x"} -->', "<!-- /typedmark:expansion -->"];
const TEXTS = [
  ...BLOCKS,
  ...RARE,
  "  - nested",
  "   x",
  "- [ ] new [[B]]",
  "3. third",
  "+ plus",
  "===",
  "[other]: B.md",
  "[ref]: B.md",
  "[^2]: https://example.com",
  "###### Six",
  "\n\nx\n\n",
];

test("after a capture, the body without the new part is the old body, and it is read as before (ER-40 to ER-46)", () => {
  const headings = { required_h2: ["Log", "Notes"], optional_h2: ["Links"], capture_h2: "Log" };
  const rules = new Map<string, number>();
  let [done, added, items] = [0, 0, 0];
  for (let seed = 1; seed <= 1500; seed++) {
    const { next: upTo, pick } = random(seed);
    const eol = pick(["\n", "\n", "\r\n"]);
    const blocks = Array.from({ length: upTo(7) }, () => {
      const block = upTo(25) === 0 ? pick(RARE) : pick(BLOCKS);
      return upTo(9) === 0 ? region(block, pick(["once", "manual"])).replace("ID", `r${upTo(1000)}`) : block;
    });
    const joined = blocks.map((block) => block + pick(["\n", "\n\n", "\n\n", "\n\n\n", "\n \n"])).join("");
    const body = (upTo(5) === 0 ? joined.trimEnd() : joined).replaceAll("\n", eol);
    const front = `---\nnote_type: task\ntitle: A\nupdated_at: 2026-01-01T00:00:00+00:00\n---\n`.replaceAll("\n", eol);
    const files = {
      "typedmark.md": config(),
      ".typedmark/schemas/task.md": schema("Tasks", {}, { headings }),
      "Tasks/A.md": front + body,
      "Tasks/B.md": "text\n",
    };
    const moving = new Moving(files);
    const text = [pick(TEXTS), ...(upTo(3) === 0 ? [pick(TEXTS)] : [])].join(pick(["\n", "\n\n", "\r\n"]));
    const heading = pick([undefined, undefined, "Log", "Notes", "Links", "Other", "### Deeper", "# Top", "New"]);
    const plan = planCapture(moving.reading(), { path: "Tasks/A.md", text, heading, addHeading: upTo(2) === 0, runtime });
    const about = [seed, text, heading, body];
    for (const { rule } of plan.unresolved) rules.set(rule, (rules.get(rule) ?? 0) + 1);
    if (plan.unresolved.length) {
      expect([about, plan.files]).toEqual([about, []]);
      continue;
    }
    moving.apply(plan);
    const whole = moving.read("Tasks/A.md");
    const now = whole.slice(bodyStart(whole));
    let start = 0;
    while (start < body.length && body[start] === now[start]) start++;
    // The new part can begin with what the old text has there too, so look for a cut that gives the old body back.
    const length = now.length - body.length;
    let cut = -1;
    for (let place = start; place >= 0 && cut < 0; place--) if (now.slice(0, place) + now.slice(place + length) === body) cut = place;
    expect([about, now, cut >= 0]).toEqual([about, now, true]);
    // The cut is not unique, and the one behind a line end is the one of the writer.
    const wanted = text.replace(/^(?:[ \t]*(?:\r\n|\n))+|(?:(?:\r\n|\n)[ \t]*)+$/gu, "").replace(/\r\n|\n/gu, eol);
    expect([about, now.includes(wanted)]).toEqual([about, true]);
    expect([about, /(?<!\r)\n/u.test(now) && eol === "\r\n"]).toEqual([about, false]);

    const without = <Part>(all: readonly Part[], some: readonly Part[]): boolean => {
      // `some` is left when one run of new parts is taken out.
      const extra = all.length - some.length;
      if (extra < 0) return false;
      return Array.from({ length: some.length + 1 }, (_, index) => [...all.slice(0, index), ...all.slice(index + extra)]).some(
        (parts) => JSON.stringify(parts) === JSON.stringify(some),
      );
    };
    const parts: Array<[string, (own: string) => unknown[]]> = [
      ["headings", extractHeadings],
      ["links", (own) => inspectBodyLinks(own).links.map(({ source, ...link }) => link)],
      ["regions", (own) => parseBodyRegions(own, "expansion").regions.map(({ descriptor, region: inside }) => ({ descriptor, inside }))],
      ["markers", (own) => expansionLinksOf({ stored: {}, body: own }).map(({ raw }) => raw)],
      ["items", (own) => taskItems(own).map(({ text: item, status, depth, heading: above }) => ({ item, status, depth, above }))],
    ];
    for (const [name, partsOf] of parts) expect([about, now, name, without(partsOf(now), partsOf(body))]).toEqual([about, now, name, true]);
    done++;
    added += extractHeadings(now).length - extractHeadings(body).length;
    items += taskItems(now).length - taskItems(body).length;
  }
  // So that the test cannot pass because each text is refused.
  expect(done).toBeGreaterThan(600);
  expect([added > 100, items > 20]).toEqual([true, true]);
  for (const rule of ["ER-42", "ER-45", "ER-46"]) expect([rule, rules.get(rule)! > 20]).toEqual([rule, true]);
}, 60_000);
