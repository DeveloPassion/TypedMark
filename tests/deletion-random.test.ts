import { expect, test } from "bun:test";
import { planDeletion } from "../src/deletion";
import { modelOf } from "../src/reading";
import { redirected } from "../src/redirected-links";
import { config, type Files, LINE, Moving, NOW, schema } from "./moves-fixture";
import { random } from "./vault-fixture";

const runtime = { instant: () => NOW, uuid: () => "" };
const link = (targets?: string[], more: object = {}) => ({ type: "link", format: "note_link", ...(targets ? { targets } : {}), nullable: true, ...more });
const kinds = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });
const list = (targets: string[] | undefined, more: object = {}) => {
  const { nullable: _, ...items } = link(targets);
  return { type: "list", items, default_value: [], ...more };
};
const TYPES: Files = {
  "typedmark.md": config(),
  ".typedmark/schemas/task.md": schema(
    "Tasks",
    {
      project: link(["project"], { relationship_kind: "belongs_to", inverse: "actions" }),
      see: link(undefined, { validate_exists: true }),
      main: link(undefined, { default_value: "[[N1]]" }),
    },
    { relationships: { belongs_to: kinds("project"), related_to: kinds(), depends_on: kinds() } },
  ),
  ".typedmark/schemas/project.md": schema(
    "Projects",
    { actions: list(["task"], { relationship_kind: "contains", inverse: "project" }), related: list(undefined) },
    { relationships: { belongs_to: kinds(), related_to: kinds(), contains: kinds("task") } },
  ),
};
const source = {
  kind: "query",
  column: "path",
  query: { specification_version: LINE, note_types: ["task"], select: [{ kind: "path", as: "path" }], order_by: [{ column: "path" }] },
};
const region = (id: string, mode: string, from: object, item: string, lines: string[]) =>
  `<!-- typedmark:expansion ${JSON.stringify({ id, mode, state: "materialized", source: from, render: { item } })} -->\n${lines.map((line) => `${line}\n`).join("")}<!-- /typedmark:expansion -->\n`;

/** A collection whose notes share names and link to each other in every form. */
function collection(seed: number) {
  const { next: upTo, pick } = random(seed);
  const places = { task: [] as string[], project: [] as string[], free: [] as string[] };
  for (let index = 0; index < 12; index++) {
    const [kind, folder] = pick([
      ["task", "Tasks"],
      ["task", "Tasks"],
      ["project", "Projects"],
      ["free", pick(["", "Loose", "Loose/Deep"])],
    ] as const);
    const path = `${folder && `${folder}/`}N${upTo(6)}.md`;
    if (!places[kind].includes(path)) places[kind].push(path);
  }
  const all = [...places.task, ...places.project, ...places.free];
  const stem = (path: string) => path.replace(/\.md$/u, "");
  const name = (path: string) => stem(path).replace(/^.*\//u, "");
  const wiki = (path: string) => pick([name(path), stem(path), path, `/${stem(path)}`, `${name(path)}.md`]);
  const inText = (from: string) => {
    const to = pick(all);
    const up = "../".repeat(from.split("/").length - 1);
    return pick([
      () => `[[${wiki(to)}]]`,
      () => `[[${wiki(to)}|shown]]`,
      () => `![[${wiki(to)}#Part]]`,
      () => `[text](${up}${to})`,
      () => `[text](<${up}${to}#part> "title")`,
      () => `\`[[${wiki(to)}]]\``,
      () => "[[Nobody]]",
    ])();
  };
  const exact = (path: string) => `[[${stem(path)}]]`;
  const owner = new Map(places.task.map((path) => [path, places.project.length && upTo(3) ? pick(places.project) : undefined]));
  const files: Files = { ...TYPES };
  for (const path of all) {
    const kind = path.startsWith("Tasks/") ? "task" : path.startsWith("Projects/") ? "project" : "free";
    const values: Record<string, unknown> = { note_type: kind, title: name(path), updated_at: "2026-01-01T00:00:00+00:00" };
    if (kind === "task") {
      if (owner.get(path)) values.project = exact(owner.get(path)!);
      if (upTo(2)) values.see = `[[${wiki(pick(all))}]]`;
      if (upTo(3) === 0) values.main = null;
    }
    if (kind === "project") {
      values.actions = places.task.filter((task) => owner.get(task) === path).map(exact);
      values.related = Array.from({ length: upTo(3) }, () => `[[${wiki(pick(all))}]]`);
    }
    if (upTo(8) === 0) values.deleted = true;
    const front =
      kind === "free"
        ? upTo(2)
          ? `---\nsee: ${JSON.stringify(inText(path))}\n---\n`
          : ""
        : `---\n${Object.entries(values)
            .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
            .join("")}---\n`;
    const body = Array.from({ length: upTo(5) }, () => `${pick(["", "- ", "> ", "## "])}${inText(path)} and ${inText(path)}\n`).join("\n");
    const expansions = [
      ...(kind !== "free" && upTo(3) === 0
        ? [
            region(
              "all",
              pick(["auto", "manual"]),
              source,
              "- [[${value}]]",
              places.task.toSorted().map((task) => `- [[${task}]]`),
            ),
          ]
        : []),
      ...(kind !== "free" && upTo(3) === 0 && places.task.length
        ? [region("one", pick(["auto", "once"]), { kind: "note_field", note: exact(pick(places.task)), field: "note_type" }, "${value}", ["task"])]
        : []),
    ];
    const text = `${front}${body}\n${expansions.join("\n")}`;
    files[path] = upTo(3) === 0 ? text.replaceAll("\n", "\r\n") : text;
  }
  return { files, all, pick };
}
/** The text without what a write gives to a note: its time, the other side of a link, and an expansion that is made again. */
const rest = (text: string) =>
  text
    .replace(/^updated_at:.*$/gmu, "")
    .replace(/^(?:project|actions):.*(?:\r?\n *- .*)*$/gmu, "")
    .replace(/(<!-- typedmark:expansion [^\n]*"mode":"auto"[^\n]*\n)[\s\S]*?(<!-- \/typedmark:expansion -->)/gu, "$1$2");

test("after a deletion, nothing but the accepted links gets worse, and each other text stays (ER-35 to ER-39)", () => {
  let [done, listed, refused] = [0, 0, 0];
  for (let seed = 1; seed <= 120; seed++) {
    const { files, all, pick } = collection(seed);
    const path = pick(all);
    const moving = new Moving(files);
    const before = modelOf(moving.reading());
    const old = new Map(moving.files);
    const first = planDeletion(moving.reading(), { path, runtime });
    const { accept } = first.left!;
    if (accept) {
      expect([seed, first.unresolved.some(({ rule }) => rule === "ER-38"), first.files]).toEqual([seed, true, []]);
      const wrong = planDeletion(moving.reading(), { path, runtime, accept: accept.replace(/^./u, (sign) => (sign === "0" ? "1" : "0")) });
      expect([seed, wrong.unresolved.some(({ rule }) => rule === "ER-38")]).toEqual([seed, true]);
    }
    const plan = planDeletion(moving.reading(), { path, runtime, accept });
    expect([seed, plan.left]).toEqual([seed, first.left]);
    if (plan.unresolved.length) {
      refused++;
      continue;
    }
    moving.apply(plan);
    const after = modelOf(moving.reading());
    expect([seed, [...moving.files.keys()].toSorted()]).toEqual([seed, [...old.keys()].filter((file) => file !== path).toSorted()]);
    for (const [file, text] of moving.files) expect([seed, file, rest(text)]).toEqual([seed, file, rest(old.get(file)!)]);

    // Another part of the tool compares what each link reaches, in the files as they are now.
    const changed = redirected(before, after).filter((found) => found.path !== path);
    const places = (links: ReadonlyArray<{ path: string; link: string; field?: string; type?: string; expansion?: string; after: string | null }>) =>
      [
        ...new Set(links.map(({ path: from, link, field, type, expansion, after }) => JSON.stringify([type ? "" : from, link, field, type, expansion, after]))),
      ].sort();
    expect([seed, places(plan.left!.links)]).toEqual([seed, places(changed.filter((found) => found.before === path))]);
    expect([seed, places(plan.left!.nowReach)]).toEqual([seed, places(changed.filter((found) => found.before === null && found.after !== null))]);
    expect([seed, changed.filter((found) => found.before !== path && found.before !== null)]).toEqual([seed, []]);

    const count = (results: typeof before.report.results) => {
      const counts = new Map<string, number>();
      for (const { path: from, rule_id, field, expansion, severity, code } of results)
        if (severity === "error" && code !== "expansion_drift") {
          const key = JSON.stringify([from, rule_id, field ?? null, expansion ?? null]);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      return counts;
    };
    const [known, now] = [count(before.report.results), count(after.report.results)];
    for (const [key, number] of now) {
      if (number <= (known.get(key) ?? 0)) continue;
      const [from, , field, expansion] = JSON.parse(key) as [string, string, string | null, string | null];
      const causes = plan.left!.links.filter((found) => found.path === from && (found.field ?? null) === field && (found.expansion ?? null) === expansion);
      expect([seed, key, causes.length > 0]).toEqual([seed, key, true]);
    }
    done++;
    listed += plan.left!.links.length;
  }
  // So that the test cannot pass because each deletion is refused.
  expect(done).toBeGreaterThan(90);
  expect(listed).toBeGreaterThan(140);
  expect(refused).toBeLessThan(30);
}, 60_000);
