import { expect, test } from "bun:test";
import { atVersion, declaredVersion, followsLine02, highestVersion, sameButVersion } from "../src/version-merge";

const marker = (version: string) =>
  `<!-- typedmark:expansion {"id":"a","source":{"kind":"query","query":{"specification_version":"${version}","note_types":["task"]}}} -->`;
const view = (own: string, query: string, extra = "") =>
  `---\n# specification_version: 0.1.0\nspecification_version: ${own} # line\nview: all\ndescription: "specification_version: 0.1.0"\nquery:\n  note_types: [task]\n  specification_version: ${query}\n${extra}---\nSee specification_version: 0.1.0.\n`;

test("only the versions that a file declares change, and every other byte stays (SCE-196)", () => {
  for (const [from, to] of [
    [view("0.1.0", "0.1.0"), view("0.2.0", "0.2.0")],
    [view("0.1.0", "'0.1.0'").replaceAll("\n", "\r\n"), view("0.2.0", "0.2.0").replaceAll("\n", "\r\n")],
    [`\uFEFF---\nquery: {a: 1, specification_version: "0.1.0"}\n---\n`, `\uFEFF---\nquery: {a: 1, specification_version: 0.2.0}\n---\n`],
    [`# Tasks é\n${marker("0.1.0")}\n`, `# Tasks é\n${marker("0.2.0")}\n`],
    // A field with that name is no version.
    ["---\nfrontmatter:\n  specification_version: {type: text}\n---\n", "---\nfrontmatter:\n  specification_version: {type: text}\n---\n"],
    ["---\n[broken specification_version: 0.1.0\n---\n", "---\n[broken specification_version: 0.1.0\n---\n"],
  ] as const) {
    expect(atVersion(Buffer.from(from), "0.2.0").toString()).toBe(to);
    expect(sameButVersion(Buffer.from(from), Buffer.from(to))).toBe(true);
  }
  expect(sameButVersion(Buffer.from(view("0.1.0", "0.1.0")), Buffer.from(view("0.2.0", "0.2.0", "label: All\n")))).toBe(false);
  // Prose is not a version, so a change there counts.
  expect(
    sameButVersion(
      Buffer.from(view("0.1.0", "0.1.0")),
      Buffer.from(view("0.1.0", "0.1.0").replace("See specification_version: 0.1.0", "See specification_version: 0.2.0")),
    ),
  ).toBe(false);
});

test("a file declares its own version, and a template that of its queries", () => {
  expect(declaredVersion(Buffer.from(view("0.2.0", "0.1.0")))).toBe("0.2.0");
  expect(declaredVersion(Buffer.from(marker("0.1.2")))).toBe("0.1.2");
  expect(declaredVersion(Buffer.from("Text.\n"))).toBeUndefined();
  expect(highestVersion(["0.1.2", "0.10.0", "0.2.0"])).toBe("0.10.0");
  expect(["0.1.0", "0.1.2", "0.2.0", "0.2.1", "0.3.0", "0.4.0", "1.0.0"].map(followsLine02)).toEqual([false, false, true, true, true, true, false]);
});
