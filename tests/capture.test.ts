import { expect, test } from "bun:test";
import { bytesOf } from "../src/bytes";
import { type CaptureRequest, planCapture } from "../src/capture";
import { digest } from "../src/digest";
import { planRetype } from "../src/retype";
import { config, type Files, LINE, Moving, NOW, schema, WRITTEN } from "./moves-fixture";

const runtime = { instant: () => NOW, uuid: () => "" };
const LOG = "Tasks/A.md";
const FRONT = "---\nnote_type: task\ntitle: A\nupdated_at: 2026-01-01T00:00:00+00:00\n---\n";
const HEADINGS = { required_h2: ["Log"], optional_h2: ["Ideas", "Notes", "Links"], capture_h2: "Log" };
const start = (body: string, headings: object | undefined = HEADINGS, more: Files = {}, front = FRONT) =>
  new Moving({
    "typedmark.md": config(),
    ".typedmark/schemas/task.md": schema("Tasks", {}, headings ? { headings } : {}),
    [LOG]: `${front}${body}`,
    ...more,
  });
type Asked = Partial<CaptureRequest>;
const capture = (moving: Moving, request: Asked | string) =>
  planCapture(moving.reading(), { path: LOG, runtime, text: "x", ...(typeof request === "string" ? { text: request } : request) });
/** The body after the text is there, or the rules against it. */
function after(body: string, request: Asked | string, headings?: object) {
  const moving = start(body, headings);
  const plan = capture(moving, request);
  if (plan.unresolved.length) {
    expect([plan.files, plan.removed]).toEqual([[], []]);
    return plan.unresolved.map(({ rule }) => rule);
  }
  moving.apply(plan);
  expect(moving.read(LOG)).toStartWith(FRONT.replace("2026-01-01T00:00:00+00:00", WRITTEN));
  return moving.read(LOG).slice(FRONT.length);
}
const why = (body: string, request: Asked | string, headings?: object) =>
  capture(start(body, headings), request)
    .unresolved.map(({ message }) => message)
    .join("\n");

test("the example of the specification (ER-40, ER-43)", () => {
  expect(after("## Log\n\n- Offer sent\n\n### Decisions\n", "- Call Ana")).toBe("## Log\n\n- Offer sent\n- Call Ana\n\n### Decisions\n");
});

test("the text goes behind the last line under the heading, and the empty lines stay behind it (ER-40, ER-43)", () => {
  for (const [body, text, expected] of [
    ["## Log\n", "x", "## Log\n\nx\n"],
    ["## Log", "x", "## Log\n\nx"],
    ["## Log\n\n\n", "x", "## Log\n\nx\n\n\n"],
    ["## Log\n## Notes\n", "x", "## Log\n\nx\n\n## Notes\n"],
    ["## Log\none\n## Notes\n", "x", "## Log\none\n\nx\n\n## Notes\n"],
    ["## Log\none\n \t\n\n## Notes\n", "x", "## Log\none\n\nx\n \t\n\n## Notes\n"],
    ["## Log\n\none\n\ntwo", "\n\nx\ny\n\n", "## Log\n\none\n\ntwo\n\nx\ny"],
    ["## Log\none\n\nNext\n===\n", "x", "## Log\none\n\nx\n\nNext\n===\n"],
    ["Log\n---\n", "x", "Log\n---\n\nx\n"],
    ["## Log ##\n", "x", "## Log ##\n\nx\n"],
    // The first heading with the level and the text counts.
    ["# Log\n\n### Log\n\n## Log\n\na\n\n## Other\n\n## Notes\n", "x", "# Log\n\n### Log\n\n## Log\n\na\n\nx\n\n## Other\n\n## Notes\n"],
  ] as const)
    expect([body, after(body, text)]).toEqual([body, expected]);
  expect(after("## One\n\na\n\n## One\n\nb\n\n## Log\n", { heading: "One", text: "x" })).toBe("## One\n\na\n\nx\n\n## One\n\nb\n\n## Log\n");
});

test("an item goes directly behind the list that it continues, and each other text gets an empty line (ER-43)", () => {
  for (const [list, text, expected] of [
    ["- a\n", "- b", "- a\n- b\n"],
    ["- a\n  - deep\n", "- b", "- a\n  - deep\n- b\n"],
    ["- [ ] a\n- [x] b\n", "- [ ] c\n  - d", "- [ ] a\n- [x] b\n- [ ] c\n  - d\n"],
    ["1. a\n2. b\n", "3. c", "1. a\n2. b\n3. c\n"],
    ["- a\nlazy\n", "- b", "- a\nlazy\n- b\n"],
    ["- a\n\n- b\n", "- c", "- a\n\n- b\n- c\n"],
    ["- a\n", "* b", "- a\n\n* b\n"],
    ["- a\n", "1. b", "- a\n\n1. b\n"],
    ["- a\n", "text", "- a\n\ntext\n"],
    ["- ```\n  code\n", "- b", "- ```\n  code\n- b\n"],
    ["> - a\n", "- b", "> - a\n\n- b\n"],
    ["text\n", "- b", "text\n\n- b\n"],
  ] as const)
    expect([list, text, after(`## Log\n\n${list}`, text)]).toEqual([list, text, `## Log\n\n${expected}`]);
  // It would be a part of the last item.
  for (const text of ["  - deep", "    more"]) expect([text, after("## Log\n\n- a\n", text)]).toEqual([text, ["ER-45"]]);
});

test("every other line stays, and the text gets the line ending of the note (ER-44)", () => {
  const front = FRONT.replaceAll("\n", "\r\n");
  const moving = start("## Log\r\n\r\none\r\n\r\n## Notes\r\n", HEADINGS, {}, front);
  moving.apply(capture(moving, "x\ny\r\nz"));
  expect(moving.read(LOG)).toBe(`${front.replace("2026-01-01T00:00:00+00:00", WRITTEN)}## Log\r\n\r\none\r\n\r\nx\r\ny\r\nz\r\n\r\n## Notes\r\n`);
  for (const text of ["", " \n\t\n"]) expect([text, after("## Log\n", text)]).toEqual([text, ["ER-40"]]);
  for (const text of ["\ud83d", "a\0"]) expect(after("## Log\n", text)).toEqual(["ER-44"]);
});

test("a heading that the type names goes to its place when the body has none (ER-41)", () => {
  const all = { required_h2: ["Log", "Next"], optional_h2: ["Ideas", "Notes", "Links"], capture_h2: "Log" };
  for (const [body, heading, expected] of [
    ["", "Log", "## Log\n\nx\n"],
    ["\n\n", "Log", "## Log\n\nx\n\n\n"],
    ["Intro\n\n## Next\n", "Log", "Intro\n\n## Log\n\nx\n\n## Next\n"],
    ["Intro\n## Next\n", "Log", "Intro\n\n## Log\n\nx\n\n## Next\n"],
    ["## Next\n\n## Links\n\n## Log\n", "Ideas", "## Next\n\n## Ideas\n\nx\n\n## Links\n\n## Log\n"],
    // `Links` comes first in the body, and `Notes` is in front of it in the list.
    ["## Links\n\n## Notes\n\n## Log\n\n## Next\n", "Ideas", "## Ideas\n\nx\n\n## Links\n\n## Notes\n\n## Log\n\n## Next\n"],
    ["## Log\n\n## Next\n\n## Ideas\n\nend", "Links", "## Log\n\n## Next\n\n## Ideas\n\nend\n\n## Links\n\nx"],
  ] as const)
    expect([body, heading, after(body, { heading }, all)]).toEqual([body, heading, expected]);
});

test("the headings of the other list say nothing about the place of a new one (ER-41)", () => {
  const headings = { required_h2: ["Log", "End"], optional_h2: ["Notes"], capture_h2: "Log" };
  expect(after("## Notes\n\n## End\n", "x", headings)).toBe("## Notes\n\n## Log\n\nx\n\n## End\n");
});

test("the links of the new text go along when the write moves the note (ER-7, ER-12)", () => {
  const moving = start("## Log\n", HEADINGS, {
    ".typedmark/schemas/task.md": {
      ...schema("Tasks", {}, { headings: HEADINGS }),
      storage: { folder_pattern: "Tasks/{updated_at:YYYY}", note_name_pattern: "{title}" },
    },
    "Tasks/B.md": "b\n",
  });
  const plan = capture(moving, "[b](B.md)");
  expect([plan.unresolved, plan.moves]).toEqual([[], [{ from: LOG, to: "Tasks/2027/A.md" }]]);
  expect(plan.files[0]!.content).toEndWith("## Log\n\n[b](../B.md)\n");
});

test("another heading needs the word of the caller and the leave of the type (ER-42)", () => {
  expect(after("## Log\n", { heading: "Other" })).toEqual(["ER-42"]);
  expect(why("## Log\n", { heading: "Other" })).toBe(
    "Tasks/A.md: the body has no heading ## Other, and its type does not name it. Ask for the new heading, or give another one",
  );
  expect(after("## Log\n\n## Notes\n", { heading: "Other", addHeading: true })).toBe("## Log\n\n## Notes\n\n## Other\n\nx\n");
  expect(after("## Log\n", { heading: "### Deep", addHeading: true })).toBe("## Log\n\n### Deep\n\nx\n");
  const closed = { ...HEADINGS, allow_other_h2: false };
  expect(after("## Log\n", { heading: "Other", addHeading: true }, closed)).toEqual(["ER-42"]);
  expect(after("## Log\n", { heading: "Notes" }, closed)).toBe("## Log\n\n## Notes\n\nx\n");
  // A level that differs is another heading.
  expect(after("## Log\n\n### Notes\n", { heading: "## Notes", text: "y" })).toBe("## Log\n\n### Notes\n\n## Notes\n\ny\n");
  for (const heading of ["", "##  ", "a\nb"]) expect([heading, after("## Log\n", { heading, addHeading: true })]).toEqual([heading, ["ER-40"]]);
  expect(after("## Log\n", { heading: "## C #", addHeading: true })).toBe("## Log\n\n## C # #\n\nx\n");
});

test("without a heading, the type says where the text goes (RHT-303)", () => {
  expect(after("## Log\n\n## Notes\n", "x", { ...HEADINGS, capture_h2: "Notes" })).toBe("## Log\n\n## Notes\n\nx\n");
  expect(after("## Log\n", "x", { required_h2: ["Log"] })).toEqual(["RHT-303"]);
  expect(why("## Log\n", "x", { required_h2: ["Log"] })).toBe("Tasks/A.md: the type task has no capture_h2, so give the heading that the text goes under");
  const moving = start("", HEADINGS, { "Free.md": "# One\n\ntext\n" });
  const free = (request: Asked) => capture(moving, { path: "Free.md", ...request });
  expect(free({}).unresolved.map(({ rule }) => rule)).toEqual(["RHT-303"]);
  moving.apply(free({ heading: "# One" }));
  expect(moving.read("Free.md")).toBe("# One\n\ntext\n\nx\n");
  moving.apply(free({ heading: "Two", addHeading: true }));
  expect(moving.read("Free.md")).toBe("# One\n\ntext\n\nx\n\n## Two\n\nx\n");
});

test("a heading in the text is deeper than the one above it (ER-45)", () => {
  expect(after("## Log\n", "### Deep\n\ny")).toBe("## Log\n\n### Deep\n\ny\n");
  for (const text of ["## Same", "# Higher", "Setext\n---", "> ## Quoted", "- # Item"]) expect([text, after("## Log\n", text)]).toEqual([text, ["ER-45"]]);
  for (const text of ["`## code`", "```\n## code\n```", "#hashtag"]) expect([text, after("## Log\n", text)]).toEqual([text, `## Log\n\n${text}\n`]);
});

test("a text that would not stand by itself is refused (ER-45)", () => {
  // The block above has no end.
  for (const open of ["```\ncode\n", "~~~\ncode", "<!-- note\n", "<pre>\na\n", "<script>\n"])
    expect([open, after(`## Log\n\n${open}`, "x")]).toEqual([open, ["ER-45"]]);
  for (const closed of ["```\ncode\n```\n", "<!-- note -->\n", "<div>\na\n", "<pre>a</pre>\n"])
    expect([closed, after(`## Log\n\n${closed}`, "x")]).toEqual([closed, `## Log\n\n${closed}\nx\n`]);
  expect(why("## Log\n\n```\ncode\n", "x")).toBe("Tasks/A.md: the text would be a part of the code block that starts on line 8 and has no end");
  // The text has no end, and something follows it.
  for (const text of ["```\ncode", "<!-- note", "<pre>"]) {
    expect([text, after("## Log\n\n## Notes\n", text)]).toEqual([text, ["ER-45"]]);
    expect([text, after("## Log\n", text)]).toEqual([text, `## Log\n\n${text}\n`]);
  }
});

test("no text splits a quote or a list whose heading is the next one (ER-40, ER-45)", () => {
  expect(after("## Log\n\na\n\n> ### Quoted\n> b\n", "x")).toBe("## Log\n\na\n\nx\n\n> ### Quoted\n> b\n");
  expect(after("## Log\n\n> a\n>\n> ### Quoted\n", "x")).toEqual(["ER-45"]);
  expect(after("## Log\n\n- a\n- ### Item\n", "- x")).toEqual(["ER-45"]);
});

test("a heading in a quote or a list item gets no text, because the text would stand outside of it (ER-40)", () => {
  for (const body of ["> ## Log\n> a\n\nb\n", "> ## Log\n> ### Deep\n", "- ## Log\n- a\n", "1. a\n2. > ## Log\n"])
    expect([body, after(body, "- x")]).toEqual([body, ["ER-40"]]);
  expect(why("a\n\n> [!note]\n> ### Log\n\nb\n", { heading: "### Log" })).toBe(
    "Tasks/A.md: the first heading ### Log is in the quote that starts on line 8, and the text would stand outside of it. Give another heading",
  );
  // The first one counts, so the text does not go to the other one without a word.
  const both = "> [!note]\n> ### Log\n\npara\n\n### Log\n\n- x\n";
  expect(why(both, { heading: "### Log" })).toBe(
    "Tasks/A.md: the first heading ### Log is in the quote that starts on line 6, and not the one on line 11. Give another heading",
  );
  expect(after(both, { heading: "### Log", addHeading: true })).toEqual(["ER-40"]);
  // Behind the real one, the quote is a part of the next section.
  expect(after("### Log\n\n- x\n\n> ### Log\n", { heading: "### Log", text: "- y" })).toBe("### Log\n\n- x\n- y\n\n> ### Log\n");
});

test("a definition in the text changes no link of the body, and a link can come along (ER-45)", () => {
  expect(after("See [a].\n\n## Log\n", "[a]: Tasks/A.md")).toEqual(["ER-45"]);
  expect(after("See [b].\n\n## Log\n", "[a]: Tasks/A.md")).toBe("See [b].\n\n## Log\n\n[a]: Tasks/A.md\n");
  expect(after("## Log\n", "[[A]] and [a](A.md)")).toBe("## Log\n\n[[A]] and [a](A.md)\n");
});

test("a footnote of one word can be added, and changes nothing else (ER-45)", () => {
  const body = "See[^1] and[^2].\n\n[^1]: One\n\n## Log\n";
  for (const text of ["[^2]: https://example.com", "[^2]: B.md", "[^2]: Two words"]) expect([text, after(body, text)]).toEqual([text, `${body}\n${text}\n`]);
  // A footnote that is there keeps its text, whichever of two a program shows.
  for (const text of ["[^1]: B.md", "[^1]: Two words", "- a\n\n  [^1]: x"]) expect([text, after(body, text)]).toEqual([text, ["ER-45"]]);
  expect(why(body, "[^1]: x")).toBe("Tasks/A.md: the body has the footnote [^1] already, and a second one can take its place");
  expect(after("See[^a].\n\n[^a]: One\n\n## Log\n", "[^A]: x")).toEqual(["ER-45"]);
  for (const code of ["```\n[^1]: a\n```\n", "    [^1]: a\n"])
    expect([code, after(`${code}\n## Log\n`, "[^1]: x")]).toEqual([code, `${code}\n## Log\n\n[^1]: x\n`]);
  // Another definition stays one, also beside a footnote.
  expect(after("See [a] and[^2].\n\n## Log\n", "[^2]: B.md\n[a]: B.md")).toEqual(["ER-45"]);
});

const expansion = (body: string, mode = "once") =>
  `<!-- typedmark:expansion {"id":"own","mode":"${mode}","state":"materialized","source":{"kind":"self_field","field":"title"},"render":{"item":"\${value}"}} -->\n${body}\n<!-- /typedmark:expansion -->\n`;

test("no text goes into an expansion, and one goes in front of it or behind it (ER-40, ER-46)", () => {
  expect(after(`## Log\n\n${expansion("A")}`, "x")).toBe(`## Log\n\n${expansion("A")}\nx\n`);
  expect(after(`## Log\n\na\n\n${expansion("### In\n\nA")}`, "x")).toBe(`## Log\n\na\n\nx\n\n${expansion("### In\n\nA")}`);
  expect(after(`## Log\n${expansion("### In\n\nA")}`, "x")).toBe(`## Log\n\nx\n\n${expansion("### In\n\nA")}`);
  expect(after(`${expansion("## Log\n\nA\n\n## Notes")}`, "x")).toEqual(["ER-46"]);
  expect(after(`${expansion("## Log\n\nA")}\n## Notes\n`, "x")).toBe(`${expansion("## Log\n\nA")}\nx\n\n## Notes\n`);
  // A new heading goes in front of the region with the next one.
  expect(after(`${expansion("## Notes\n\nA")}`, { heading: "Ideas" }, { ...HEADINGS, required_h2: [], capture_h2: "Notes" })).toBe(
    `## Ideas\n\nx\n\n${expansion("## Notes\n\nA")}`,
  );
});

test("no text goes into a block that a change of type left (ER-46)", () => {
  const block = "```typedmark-preserved\nold\n```\n";
  expect(after(`## Log\n\n${block}`, "x")).toBe(`## Log\n\n${block}\nx\n`);
  expect(after("## Log\n\n```typedmark-preserved\nold\n", "x")).toEqual(["ER-46"]);
  // A change of type looks for the last code block, so no other one goes behind it, and no second one comes.
  for (const text of ["```js\na\n```", "- a\n\n  ~~~\n  b\n  ~~~", "> ```\n> a\n> ```"]) {
    expect([text, after(`## Log\n\n${block}`, text)]).toEqual([text, ["ER-46"]]);
    expect([text, after(`## Log\n\n${block}`, { heading: "New", addHeading: true, text })]).toEqual([text, ["ER-46"]]);
    expect([text, after(`## Log\n\n## Notes\n\n${block}`, text)]).toEqual([text, `## Log\n\n${text}\n\n## Notes\n\n${block}`]);
  }
  expect(after(`## Log\n\n## Notes\n\n${block}`, block)).toEqual(["ER-46"]);
  expect(after("## Log\n", block)).toBe(`## Log\n\n${block}`);
  expect(after("## Log\n", `${block}\n${block}`)).toEqual(["ER-46"]);
  expect(after(`## Log\n\n${block}`, "    indented code")).toBe(`## Log\n\n${block}\n    indented code\n`);
});

test("text behind the block of a change of type does not cost the block (ER-46, RT-19)", () => {
  const moving = start("## Log\n", HEADINGS, {
    ".typedmark/schemas/task.md": schema("Tasks", { size: { type: "text", nullable: true } }, { headings: HEADINGS }),
    ".typedmark/schemas/memo.md": schema("Memos", {}),
    "Tasks/B.md": "---\nnote_type: task\ntitle: B\nsize: big\n---\n## Log\n\n- a\n",
  });
  const to = (type: string) => {
    const plan = planRetype(moving.reading(), moving.files.has("Tasks/B.md") ? "Tasks/B.md" : "Memos/B.md", type, {});
    expect(plan.unresolved).toEqual([]);
    moving.apply(plan.edit!);
  };
  to("memo");
  const path = [...moving.files.keys()].find((file) => file.endsWith("/B.md"))!;
  expect(moving.read(path)).toContain("size: big");
  const plan = capture(moving, { path, heading: "Later", addHeading: true, text: "- late" });
  expect(plan.unresolved).toEqual([]);
  moving.apply(plan);
  expect(moving.read(path)).toEndWith("```\n\n## Later\n\n- late\n");
  to("task");
  const back = moving.read([...moving.files.keys()].find((file) => file.endsWith("/B.md"))!);
  expect([back.includes("size: big"), back.includes("- late"), back.includes("typedmark-preserved")]).toEqual([true, true, false]);
});

test("a marker in the text is one that the note can have, or the text is refused (ER-45)", () => {
  expect(after("## Log\n", expansion("A"))).toBe(`## Log\n\n${expansion("A")}`);
  expect(after("## Log\n", expansion("A").split("\n")[0]!)).not.toBeString();
  expect(after("## Log\n", "<!-- /typedmark:expansion -->")).not.toBeString();
  expect(after(`## Log\n\n${expansion("A")}`, expansion("B"))).not.toBeString();
  expect(after(`## Log\n\n## Notes\n\n${expansion("A")}`, expansion("A").split("\n")[0]!)).not.toBeString();
  const region = ['<!-- typedmark:template-region {"id":"one"} -->', "<!-- /typedmark:template-region -->"];
  for (const [marker, name] of [
    [region[0]!, "a template region"],
    [region[1]!, "a template region"],
    [expansion("A").split("\n")[0]!, "an expansion"],
    ["<!-- /typedmark:expansion -->", "an expansion"],
  ] as const)
    expect([marker, after("## Log\n", marker), why("## Log\n", marker)]).toEqual([
      marker,
      ["ER-45"],
      `Tasks/A.md: the text has a marker of ${name} without its other one`,
    ]);
  expect(after("## Log\n", `\`\`\`\n${region[0]}\n\`\`\``)).toBeString();
  // Nobody can refresh a text that is not in the note yet.
  expect(after("## Log\n", expansion("A", "auto"))).toBe(`## Log\n\n${expansion("A", "auto")}`);
  expect(why("## Log\n", expansion("Old", "auto"))).toBe(
    "Tasks/A.md: expansion own: the text between its markers is not the current one. Add it with the current text",
  );
  // One that the note had gets another reason.
  const dated = expansion("2026-01-01T00:00:00+00:00", "manual").replace('"field":"title"', '"field":"updated_at"');
  expect(dated).toContain("updated_at");
  expect(why(`${dated}\n## Log\n`, "x")).toStartWith("Tasks/A.md: expansion own: ");
  expect(why(`${dated}\n## Log\n`, "x")).not.toContain("Add it with the current text");
});

test("a delimiter in the text is no frontmatter", () => {
  expect(after("## Log\n", "---\ntitle: B\n---")).toEqual(["ER-45"]);
  expect(after("## Log\n", "---")).toBe("## Log\n\n---\n");
  // The file starts as frontmatter does, and has no end of it.
  const moving = start("", HEADINGS, { "Free.md": "---\na: 1\n\n## Log\n", "Empty.md": "---\ntitle: E\n---" });
  expect(capture(moving, { path: "Free.md", heading: "Log", text: "---" }).unresolved.map(({ rule }) => rule)).toEqual(["ER-45"]);
  // The last line of the file is the closing delimiter.
  moving.apply(capture(moving, { path: "Empty.md", heading: "Log", addHeading: true }));
  expect(moving.read("Empty.md")).toBe("---\ntitle: E\n---\n## Log\n\nx\n");
});

test("a new error on the note stops the text, and an old one does not (ER-45)", () => {
  const titled = { ...HEADINGS, require_h1_title: true };
  expect(after("# A\n\n## Log\n", { heading: "# B", addHeading: true }, titled)).toEqual(["RHT-53"]);
  expect(after("# B\n\n## Log\n", "x", titled)).toBe("# B\n\n## Log\n\nx\n");
});

test("the values that the text changes follow, and so do the expansions (MN-303, ER-47)", () => {
  const source = {
    kind: "query",
    column: "text",
    query: { specification_version: LINE, rows: "items", select: [{ kind: "item", property: "text", as: "text" }], order_by: [{ column: "text" }] },
  };
  const list = (...items: string[]) =>
    `<!-- typedmark:expansion ${JSON.stringify({ id: "all", mode: "auto", state: "materialized", source, render: { item: "- ${value}" } })} -->\n${items.map((item) => `- ${item}\n`).join("")}<!-- /typedmark:expansion -->\n`;
  const front = `---\nnote_type: task\ntitle: B\nupdated_at: 2026-01-01T00:00:00+00:00\n---\n`;
  const extensions = { ...config().extensions, "typedmark:items": "0.1.0" };
  const moving = start("## Log\n\n- [ ] one\n", HEADINGS, { "typedmark.md": { ...config(), extensions }, "Tasks/B.md": `${front}## Log\n\n${list("one")}` });
  expect(moving.findings()).toEqual([]);
  const plan = capture(moving, "- [ ] two");
  expect([plan.unresolved, plan.refreshed]).toEqual([[], [{ path: "Tasks/B.md", expansions: ["all"] }]]);
  moving.apply(plan);
  expect(moving.read("Tasks/B.md")).toEndWith(list("one", "two"));
  expect(moving.stored(LOG, "updated_at")).toBe(WRITTEN);
  expect(moving.findings()).toEqual([]);
});

test("only the note that the caller saw gets the text, and half of a write stops it (ER-14)", () => {
  const moving = start("## Log\n");
  const seen = digest(bytesOf(moving.read(LOG)));
  expect(capture(moving, { digest: seen }).unresolved).toEqual([]);
  // The plan says which text it read, also when something is against it.
  expect([capture(moving, {}).digest, capture(moving, { heading: "Other" }).digest]).toEqual([seen, seen]);
  moving.write(LOG, `${moving.read(LOG)}more\n`);
  expect(capture(moving, { digest: seen }).unresolved.map(({ rule }) => rule)).toEqual(["ER-14"]);
  expect(capture(moving, { digest: seen }).digest).toBeUndefined();
  expect(capture(moving, { path: "Tasks/None.md" }).unresolved.map(({ rule }) => rule)).toEqual(["ER-14"]);
  expect(planCapture(moving.reading("half of a write"), { path: LOG, text: "x" }).unresolved).toEqual([{ rule: "ER-14", message: "half of a write" }]);
});

test("a type with errors names no headings, so only a heading that is there gets text", () => {
  const moving = start("## Log\n", undefined, { ".typedmark/schemas/task.md": { ...schema("Tasks", {}), headings: { capture_h2: "Log" } } });
  expect(moving.findings()).not.toEqual([]);
  expect(capture(moving, {}).unresolved.map(({ rule }) => rule)).toEqual(["RHT-303"]);
  expect(capture(moving, { heading: "New", addHeading: true }).unresolved.map(({ rule }) => rule)).toEqual(["ER-42"]);
  expect(capture(moving, { heading: "Log" }).unresolved).toEqual([]);
});
