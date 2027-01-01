import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeAll, removeFile, removeTemporary } from "../src/removal";
import { readStableCollection } from "../src/snapshot";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function folder() {
  const root = mkdtempSync(join(tmpdir(), "typedmark removal é "));
  roots.push(root);
  mkdirSync(join(root, "à/b"), { recursive: true });
  for (const path of ["à/ü.md", "à/b/c.md"]) writeFileSync(join(root, path), "x");
  return root;
}

test("a file goes away, and one that is missing is no error", () => {
  const root = folder();
  for (let round = 0; round < 2; round++) removeFile(join(root, "à/ü.md"));
  expect(readdirSync(join(root, "à"))).toEqual(["b"]);
  expect(() => removeFile(join(root, "à"))).toThrow();
});

test("a folder goes away with everything in it, and nothing behind a link does", () => {
  const [root, other] = [folder(), folder()];
  symlinkSync(other, join(root, "à/link"), "junction");
  chmodSync(join(root, "à/b/c.md"), 0o444);
  for (let round = 0; round < 2; round++) removeAll(join(root, "à"));
  expect(readdirSync(root)).toEqual([]);
  expect(existsSync(join(other, "à/b/c.md"))).toBe(true);
});

test("a slash after a link does not lead behind it", () => {
  const [root, other] = [folder(), folder()];
  symlinkSync(other, join(root, "link"), "junction");
  // Linux refuses it, and Windows removes the link.
  try {
    removeAll(`${join(root, "link")}/`);
  } catch {}
  expect(existsSync(join(other, "à/b/c.md"))).toBe(true);
});

test("a temporary folder that a scanner holds is tried again, and never costs the answer", () => {
  const root = folder();
  const held = () => {
    throw Object.assign(new Error("ENOTEMPTY: directory not empty, rmdir"), { code: "ENOTEMPTY" });
  };
  const spy = spyOn(fs, "rmdirSync").mockImplementationOnce(held).mockImplementationOnce(held);
  try {
    removeTemporary(join(root, "à"));
    expect(existsSync(join(root, "à"))).toBe(false);
    spy.mockImplementation(held);
    expect(readStableCollection(root, () => "answer")).toBe("answer");
  } finally {
    spy.mockRestore();
  }
});

test("no source file uses the functions of Node that fail without a word on Windows", () => {
  const source = resolve(import.meta.dir, "../src");
  const files = readdirSync(source, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".ts"));
  const users = files.filter((path) => /\b(?:rmSync|cpSync)\b(?!`)/u.test(readFileSync(join(source, path), "utf8")));
  expect(users).toEqual([]);
});
