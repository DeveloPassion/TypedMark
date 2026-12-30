import { expect, test } from "bun:test";
import { isIP } from "node:net";
import { serialize } from "node:v8";
import { createHash } from "node:crypto";
import { bytesOf, isUtf8, sameBytes, textOf } from "../src/bytes";
import { equalParts } from "../src/cycles";
import { digest, digestOfText } from "../src/digest";
import { keyOf } from "../src/note-cache";
import { basename, dirname, join, normalize, relative } from "../src/posix-path";
import { isUriReference } from "../src/uri-syntax";

/** Every text of up to `length` parts. */
function texts(parts: readonly string[], length: number): string[] {
  const all = [""];
  for (let from = 0, round = 0; round < length; round++) {
    const to = all.length;
    for (; from < to; from++) for (const part of parts) all.push(all[from]! + part);
  }
  return all;
}

test("paths are the ones of Node, on each platform", () => {
  // For slashes alone and a suffix, `basename` of Node gives the slashes.
  const paths = texts(["/", ".", "a", "..", "b.md", ".md", "\\"], 5).filter((path) => !/^\/{2,}$/u.test(path));
  const answers = paths.map((path) => [path, basename(path), basename(path, ".md"), dirname(path), normalize(path), join("x/y", path), join(path, "../n.md")]);
  // The digest of the answers of Node 24. Bun 1.3.14 gives other ones for a name that ends in two dots, such as `a../`.
  expect(digestOfText(JSON.stringify(answers))).toBe("8c36ad4b19ab722901655ab7e5f678fc3c5411448ab5d6abeffbf41002bdccc8");
});

test("the way from one folder to another one", () => {
  for (const [from, to, way] of [
    ["", "", ""],
    [".", ".", ""],
    [".", "A/B", "A/B"],
    ["A/B", ".", "../.."],
    ["A/B", "A/B", ""],
    ["A/B", "A/C/D", "../C/D"],
    ["A", "AB", "../AB"],
    ["A/./B/..", "A/C//D", "C/D"],
  ] as const)
    expect([from, to, relative(from, to)]).toEqual([from, to, way]);
});

test("an IPv6 address is one of Node, without a zone", () => {
  const addresses = [
    ...texts(["1", ":", "::", "ff:", "12345", "1.2.3.4"], 5),
    ...texts(["1:", "0:"], 7).flatMap((start) => [`${start}1`, `${start}1.2.3.4`, `${start}:1`, `${start}:1.2.3.4`, `${start}:`]),
    ...["::1.2.3.256", "::01.2.3.4", "::1.2.3", "1.2.3.4::", "::g", "::1%eth0", "::1\n", "::ffff:1.2.3.4\n"],
  ];
  const wrong = addresses.filter((address) => isUriReference(`http://[${address}]/`) !== (!address.includes("%") && isIP(address) === 6));
  expect(wrong).toEqual([]);
});

const holder = (own: unknown) => {
  const value: Record<string, unknown> = { own };
  value.self = value;
  return value;
};
const ring = (length: number) => {
  const first: unknown[] = [];
  let last = first;
  for (let index = 1; index < length; index++) last.push((last = []));
  last.push(first);
  return first;
};
const VALUES: Array<() => unknown> = [
  () => 0,
  () => -0,
  () => 1,
  () => 1n,
  () => "1",
  () => "1n",
  () => "",
  () => Number.NaN,
  () => null,
  () => undefined,
  () => true,
  () => "true",
  () => [],
  () => [undefined],
  () => [null],
  () => ["a,b"],
  () => ["a", "b"],
  () => [["a"], "b"],
  () => ({}),
  () => ({ a: undefined }),
  () => ({ a: 1, b: 2 }),
  () => ({ "a:1,b": 2 }),
  () => ({ a: [1, 2] }),
  () => ({ a: [1], b: [2] }),
  () => Object.assign(Object.create(null), { a: 1, b: 2 }),
  () => new Date(0),
  () => new Date(1),
  () => new Date(Number.NaN),
  () => new Uint8Array([1, 2]),
  () => new Uint8Array([12]),
  () => holder(1),
  () => holder(2),
  () => ring(1),
  () => ring(2),
  () => ring(3),
  () => "\ud800",
  () => "\ufffd",
];

test("each value has equal parts only with itself", () => {
  const wrong: Array<[number, number]> = [];
  VALUES.forEach((left, i) =>
    VALUES.forEach((right, j) => {
      if (equalParts(left(), right()) !== (i === j)) wrong.push([i, j]);
    }),
  );
  expect(wrong).toEqual([]);
  expect(equalParts({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
});

test("a key belongs to one value, and tells the order of its parts and where one value stands twice", () => {
  const shared = { a: 1 };
  const more: Array<() => unknown> = [
    () => ({ b: 2, a: 1 }),
    () => [shared, shared],
    () => [{ a: 1 }, { a: 1 }],
    () => new Map<unknown, unknown>([["a", 1]]),
    () => new Map<unknown, unknown>([[1, "a"]]),
    () =>
      new Map<unknown, unknown>([
        ["a", 1],
        ["b", 2],
      ]),
    () => new Set(["a", 1]),
    () => new Set([1, "a"]),
    () => "#0",
    () => "{}",
  ];
  const known = new Map<string, string>();
  for (const value of [...VALUES, ...more]) {
    const key = keyOf(value());
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(keyOf(value())).toBe(key);
    // `serialize` is what made the key before. It takes an object without a prototype for one with it, and so does this one.
    const before = serialize(value()).toString("hex");
    expect(known.get(key!) ?? before).toBe(before);
    known.set(key!, before);
  }
  expect(known.size).toBe(VALUES.length + more.length - 1);
  expect(keyOf(() => 1)).toBeUndefined();
  expect(keyOf({ a: Symbol("s") })).toBeUndefined();
  class Own {}
  expect(keyOf([new Own()])).toBeUndefined();
});

test("bytes are UTF-8 when their text gives them again", () => {
  const bytes = (...values: number[]) => new Uint8Array(values);
  for (const good of [bytes(), bytesOf("Caf\u00e9 \u{1f600}"), bytes(0xef, 0xbb, 0xbf, 0x61), bytesOf("\ufffd"), bytes(0)]) {
    expect(isUtf8(good)).toBe(true);
    expect(sameBytes(bytesOf(textOf(good)), good)).toBe(true);
  }
  // Latin-1, a cut character, a long form, half of a pair, and a number above the last character.
  for (const wrong of [bytes(0xe9), bytes(0xe2, 0x82), bytes(0xc0, 0x80), bytes(0xed, 0xa0, 0x80), bytes(0xf4, 0x90, 0x80, 0x80)]) {
    expect(isUtf8(wrong)).toBe(false);
    expect(sameBytes(bytesOf(textOf(wrong)), wrong)).toBe(false);
  }
});

test("a digest is the one of Node", () => {
  const sha = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");
  for (const length of [0, 1, 55, 56, 63, 64, 65, 1000]) {
    const bytes = Uint8Array.from({ length }, (_, index) => index);
    expect(digest(bytes)).toBe(sha(bytes));
  }
  for (const text of ["", "é😀", "\ud800x"]) expect(digestOfText(text)).toBe(sha(text));
});
