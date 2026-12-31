import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { planAdoption } from "../src/adopt";
import { composeSystems } from "../src/compose";
import { planUpdate } from "../src/update";
import { folder, release, system, type } from "./compose-fixture";
import { schemaDirectory, write } from "./update-fixture";

type Listed = { name: string } | string;
const nameOf = (entry: Listed) => (typeof entry === "string" ? entry : entry.name);
/** Do the same work with folders that list their names in one order and in the other one, as two file systems can. */
async function inBothOrders<Answer>(work: () => Answer | Promise<Answer>): Promise<[Answer, Answer]> {
  const list = fs.readdirSync as (...given: unknown[]) => Listed[];
  const answers: Answer[] = [];
  for (const order of [1, -1]) {
    const spy = spyOn(fs, "readdirSync").mockImplementation(((...given: unknown[]) =>
      [...list(...given)].sort((left, right) => (nameOf(left) < nameOf(right) ? -order : order))) as never);
    try {
      answers.push(await work());
    } finally {
      spy.mockRestore();
    }
  }
  return answers as [Answer, Answer];
}
const shared = (field: string) => ({
  ".typedmark/schemas/person.md": type("person", [`${field}: {type: text, nullable: true}`]),
  ".typedmark/schemas/place.md": type("place", [`${field}: {type: text, nullable: true}`]),
  ".typedmark/templates/shared.md": "Same\n",
  ".typedmark/templates/Zoo.md": "Zoo\n",
  LICENSE: `License of ${field}\n`,
  "NOTICE.txt": field,
});

test("a composition reports the files that several sources have in one order on every system", async () => {
  const [first, second] = [system("first", { files: shared("email") }), system("second", { files: shared("phone") })];
  const names = { collectionName: "mine", description: "Mine.", schemaDirectory };
  const [one, other] = await inBothOrders(() => composeSystems({ sourceRoots: [first, second], targetRoot: join(folder(), "mine"), ...names }));
  expect(one.collisions.map(({ artifact }) => artifact)).toEqual([
    ".typedmark/schemas/person.md",
    ".typedmark/schemas/place.md",
    ".typedmark/templates/Zoo.md",
    ".typedmark/templates/shared.md",
  ]);
  for (const part of ["collisions", "createdPaths", "report", "settings"] as const) expect(other[part]).toEqual(one[part]);
});

test("the plan of an update has one order too", async () => {
  const more = { ".typedmark/schemas/zone.md": type("zone"), ".typedmark/schemas/area.md": type("area") };
  const added = ["zone", "area"].flatMap((name) => [`{op: add_note_type, note_type: ${name}}`, `{op: add_field, note_type: ${name}, field: title}`]);
  const [old, next] = [release("task"), release("task", {}, added)];
  for (const [path, content] of Object.entries(more)) write(next, path, content);
  const root = join(folder(), "mine");
  await composeSystems({ sourceRoots: [old], targetRoot: root, collectionName: "mine", description: "Mine.", schemaDirectory, alone: true });
  const [one, other] = await inBothOrders(() => planUpdate({ collectionRoot: root, fromRoot: old, toRoot: next, schemaDirectory }));
  expect(one.files.length).toBeGreaterThan(2);
  expect(other).toEqual(one);
});

test("the inner collections of an adoption have one order too", async () => {
  const notes = folder();
  for (const path of ["B/typedmark.md", "a/typedmark.md", "C/typedmark.md", "C/Note.md"]) write(notes, path, "---\nname: inner\n---\n");
  const adopt = () => planAdoption({ folder: notes, systemRoots: [system("task")], collectionName: "mine", description: "Mine.", schemaDirectory });
  const [first, second] = await inBothOrders(adopt);
  expect(first.warnings.map((warning) => /^CM-546 (\S+)/u.exec(warning)![1])).toEqual(["B/typedmark.md", "C/typedmark.md", "a/typedmark.md"]);
  expect(second).toEqual(first);
});
