import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const source = resolve(import.meta.dir, "../src");
const golden = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/fixtures/golden");

/** Rules that the validator or a query can report and that no golden vector can show, or shows yet. */
const NOT_SHOWN: Record<string, string[]> = {
  "the fixture gate of the specification rejects the artifact, so its shape is tested there": [
    ...["CM-1", "CM-146", "CM-150", "CM-152", "CM-153", "CM-242", "CM-243", "CM-279", "CM-410", "CM-413", "CM-496", "CM-499"],
    ...["CM-534", "CM-537", "CM-538", "EXT-2", "EXT-4", "EXT-6", "FND-5", "NTS-4", "RHT-67"],
    ...["SCE-95", "SCE-96", "SCE-97", "SCE-98", "SCE-101", "SCE-102"],
  ],
  "another check reports the case first": ["CM-301", "FDR-7", "FDR-29", "FDR-142", "FND-71", "NTS-47"],
  "it needs a collection that changes during the read": ["CM-305"],
  "it needs two folder names that some file systems cannot keep apart": ["CM-24"],
  "the text and the validator do not agree yet (issues 63 to 66 and TypedMarkSpecification 216)": [
    "CM-307",
    "FND-76",
    "NTS-45",
    "NTS-71",
    "QRY-2",
    "RHT-163",
    "RHT-185",
    "RHT-190",
    "RHT-213",
  ],
};

/** The rule identifiers in the modules that validation and queries load. Comments do not count. */
function reported(): Set<string> {
  const modules = new Set<string>();
  const rules = new Set<string>();
  const visit = (name: string) => {
    const path = join(source, `${name}.ts`);
    if (modules.has(name) || !existsSync(path)) return;
    modules.add(name);
    const text = readFileSync(path, "utf8");
    for (const [, imported] of text.matchAll(/from "\.\/([\w-]+)"/gu)) visit(imported!);
    const code = text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu, "");
    for (const [, rule] of code.matchAll(/["'`]([A-Z]{2,3}-\d+)["'`: ]/gu)) rules.add(rule!);
  };
  visit("validator");
  visit("query");
  return rules;
}

/** The rule identifiers that an expected report or an expected query error names. */
function shown(): Set<string> {
  const rules = new Set<string>();
  const read = (...path: string[]) => (existsSync(join(golden, ...path)) ? JSON.parse(readFileSync(join(golden, ...path), "utf8")) : undefined);
  for (const name of readdirSync(golden)) {
    for (const result of read(name, "expected-validation-report.json")?.results ?? []) rules.add(result.rule_id);
    for (const query of read(name, "query-cases.json") ?? []) if (query.expected_error) rules.add(query.expected_error);
  }
  return rules;
}

test("each rule that the validator can report has a golden vector or a reason", () => {
  const covered = shown();
  const missing = [...reported()].filter((rule) => !covered.has(rule));
  // A rule that gets a vector, or that the validator no longer reports, also leaves the list.
  expect(missing.sort()).toEqual(Object.values(NOT_SHOWN).flat().sort());
});
