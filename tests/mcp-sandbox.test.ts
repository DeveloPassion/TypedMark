import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, Sandbox, type Limits } from "../src/mcp/sandbox";

const sandboxes: Sandbox[] = [];
afterAll(() => sandboxes.forEach((sandbox) => sandbox.close()));
type Call = (operation: string, given: string) => string;
const echo: Call = (_, given) => JSON.stringify({ value: JSON.parse(given) });
const shared = new Sandbox();
sandboxes.push(shared);
function limited(limits: Partial<Limits>) {
  const sandbox = new Sandbox({ ...LIMITS, ...limits });
  sandboxes.push(sandbox);
  return sandbox;
}
async function run(code: string, { sandbox = shared, call = echo }: { sandbox?: Sandbox; call?: Call } = {}) {
  const { value, error, lost, logs } = (await sandbox.run({ code, operations: ["echo", "other"], call, signal: new AbortController().signal }))!;
  return { value: value === undefined ? undefined : JSON.parse(value), error, logs, ...(lost ? { lost } : {}) };
}
const busy = (time: number) => {
  for (const end = performance.now() + time; performance.now() < end; );
};

test("the code returns data, and can await", async () => {
  expect((await run("return { a: [1, 'é😀\\u0000'], b: null }")).value).toEqual({ a: [1, "é😀\u0000"], b: null });
  expect((await run("return await Promise.all([1, 2].map(async (n) => (await n) * 2)) // the end")).value).toEqual([2, 4]);
  expect(await run("1 + 1")).toEqual({ value: undefined, error: undefined, logs: [] });
  expect((await run("return [2n, 9007199254740993n, NaN, -1 / 0, new Set([1]), new Map([['a', 1]])]")).value).toEqual([
    2,
    "9007199254740993",
    "NaN",
    "-Infinity",
    [1],
    { a: 1 },
  ]);
});

test("a promise that is lost or that nothing resolves is an error", async () => {
  expect((await run("return [1].map(async () => 1)")).error?.message).toBe("A promise is no data. Put await before it");
  expect((await run("await new Promise(() => {})")).error?.message).toContain("no timers");
});

test("the code reaches nothing of the machine", async () => {
  const names = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "setTimeout",
    "setInterval",
    "queueMicrotask",
    "process",
    "require",
    "Bun",
    "std",
    "os",
    "WebAssembly",
  ];
  expect((await run(`return ${JSON.stringify(names)}.filter((name) => name in globalThis)`)).value).toEqual([]);
  expect((await run("return await import('node:fs')")).error).toBeDefined();
  expect((await run("return (function () { return this })().constructor.constructor('return typeof process')()")).value).toBe("undefined");
  // The functions behind the operations have no way back to this process either.
  expect((await run("return typedmark.echo.constructor('return typeof process')()")).value).toBe("undefined");
});

test("the process of the sandbox runs nothing of the folder where the server started", async () => {
  const [before, folder] = [process.cwd(), mkdtempSync(join(tmpdir(), "typedmark-sandbox-"))];
  writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./other.ts"]\n');
  writeFileSync(join(folder, "other.ts"), 'require("node:fs").writeFileSync("ran.txt", "")');
  try {
    process.chdir(folder);
    expect((await run("return 1", { sandbox: limited({}) })).value).toBe(1);
    expect(existsSync(join(folder, "ran.txt"))).toBe(false);
  } finally {
    process.chdir(before);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("each code starts in a new context", async () => {
  await run("globalThis.left = 1; Object.prototype.left = 1; JSON.stringify = () => '7'; Array.prototype.map = null; typedmark.echo = 1;");
  expect((await run("return [typeof left, ({}).left ?? 0, typedmark.echo(1), [1].map(String)]")).value).toEqual(["undefined", 0, [1], ["1"]]);
});

test("an error says where it is, and a hostile one says at least something", async () => {
  expect((await run("\n\nthrow new RangeError('no')")).error).toEqual({ name: "RangeError", message: "no", line: 3 });
  expect((await run("return 1 +")).error).toMatchObject({ name: "SyntaxError", line: 2 });
  expect((await run("throw { a: 1 }")).error).toEqual({ message: '{"a":1}' });
  expect((await run("throw { toJSON() { throw 1 }, toString: null }")).error?.message).toContain("cannot be shown");
  expect((await run("const e = new Error('x'); Object.defineProperty(e, 'message', { get() { throw 1 } }); throw e")).error?.message).toBeString();
});

test("an operation that fails throws an error that the code can catch", async () => {
  const call: Call = () => JSON.stringify({ error: { message: "Two notes", rule_id: "NL-19", paths: ["a.md", "b.md"] } });
  const caught = await run("try { typedmark.echo() } catch (error) { return [error instanceof Error, error.message, error.rule_id, error.paths] }", { call });
  expect(caught.value).toEqual([true, "Two notes", "NL-19", ["a.md", "b.md"]]);
  expect((await run("\ntypedmark.echo()", { call })).error).toEqual({
    name: "Error",
    message: "Two notes",
    rule_id: "NL-19",
    paths: ["a.md", "b.md"],
    line: 2,
  });
});

test("the values for an operation keep their kind", async () => {
  expect((await run("return typedmark.echo('n1', 5n, undefined, { a: 1.5, b: null, c: [new Set([1]), new Map([['k', 'v']])] })")).value).toEqual([
    "sn1",
    "n5",
    "u",
    { a: 1.5, b: null, c: [[1], { k: "sv" }] },
  ]);
  for (const value of ["NaN", "1 / 0", "() => 1", "Symbol()", "Promise.resolve(1)", "{ a: [NaN] }"])
    expect((await run(`return typedmark.echo(${value})`)).error?.name).toBe("TypeError");
  expect((await run("const a = {}; a.a = a; typedmark.echo(a)")).error?.name).toBe("TypeError");
});

test("an object around a value is that value, and no letter before a text gets lost", async () => {
  const boxed = "[new String('soon'), new String('n12'), new String('u'), Object('hello'), new Number(5), Object(5n), new Boolean(false)]";
  expect((await run(`return typedmark.echo(${boxed})`)).value).toEqual([["ssoon", "sn12", "su", "shello", 5, "n5", false]]);
  expect((await run(`return ${boxed}`)).value).toEqual(["soon", "n12", "u", "hello", 5, 5, false]);
  expect((await run("return new Number(NaN)")).value).toBe("NaN");
});

test("a value that JSON would change without a word is refused", async () => {
  const wrong: Record<string, string> = {
    "new Number(NaN)": "NaN is no value",
    "new Date('31/02/2027')": "This Date is invalid",
    "new Date(Date.UTC(2027, 1, 3, 10))": "Give the text, such as 2027-02-03 or 2027-02-03T10:00:00.000Z",
    "/a/": "Give its text",
  };
  for (const [value, message] of Object.entries(wrong))
    expect([value, (await run(`return typedmark.echo({ a: [${value}] })`)).error]).toEqual([
      value,
      { name: "TypeError", message: expect.stringContaining(message), line: 1 },
    ]);
});

test("the code cannot change what an operation gets", async () => {
  for (const to of ["null", "5", "'abc'", "undefined", "({ length: 1, 0: 'x' })"])
    expect((await run(`Array.prototype.toJSON = () => ${to}; const got = typedmark.echo(["a"]); delete Array.prototype.toJSON; return got`)).value).toEqual([
      ["sa"],
    ]);
  const changes =
    "const [boxed, map] = [new String('t'), new Map([['k', 1]])]; BigInt.prototype.toJSON = () => 7; Object.keys = Object.fromEntries = String = Number = Reflect.apply = null; Array.prototype.push = null;";
  expect((await run(`${changes} return typedmark.echo({ a: 5n, b: boxed }, map)`)).value).toEqual([{ a: "n5", b: "st" }, { k: 1 }]);
});

test("a promise that fails and that nobody waits for is an error", async () => {
  const call: Call = () => JSON.stringify({ error: { message: "No note", rule_id: "NL-19", paths: ["a.md"] } });
  const lost = [
    "[1].forEach(async () => { typedmark.echo() })",
    "[1].forEach(() => work())",
    "[1].map(async () => typedmark.echo())",
    "(async () => { typedmark.echo() })()",
    "work()",
    "if (true) work(); else work()",
    "true && work()",
    "Promise.reject(1).catch(() => typedmark.echo())",
    "new Promise(() => typedmark.echo())",
  ];
  for (const code of lost) {
    const { value, error, lost } = await run(`const work = async () => typedmark.echo();\n${code}\nreturn 1`, { call });
    expect([code, value, error, lost]).toEqual([
      code,
      1,
      undefined,
      {
        name: "Error",
        message: expect.stringMatching(/^A promise failed, and the code did not wait there.* The reason: No note$/su),
        rule_id: "NL-19",
        paths: ["a.md"],
        line: code.includes("work()") ? 1 : 2,
      },
    ]);
  }
  expect((await run("[1, 2].forEach(async () => { throw 1 })")).lost?.message).toStartWith("2 promises failed");
  const waited = [
    "let p; p = work(); try { await p } catch {}",
    "const p = [1].map(work); await Promise.allSettled(p)",
    "await work().catch(() => {})",
    "work().catch(() => {})",
    "[1].forEach(async () => { try { await work() } catch {} })",
    "const all = {}; [1].forEach((n) => (all[n] = work())); await Promise.allSettled(Object.values(all))",
  ];
  for (const code of waited)
    expect([code, await run(`const work = async () => typedmark.echo();\n${code}\nreturn 1`, { call })]).toEqual([
      code,
      { value: 1, error: undefined, logs: [] },
    ]);
});

test("a promise that the code handles later does not cost the result", async () => {
  const codes = [
    "const ps = [work(), work()]; ps.reverse(); return (await Promise.allSettled(ps)).length",
    "const all = []; const track = (p) => (all.push(p), p); track(work()); track(work()); return (await Promise.allSettled(all)).length",
  ];
  for (const code of codes) expect(await run(`const work = async () => { throw 1 };\n${code}`)).toMatchObject({ value: 2, error: undefined });
  // An own forEach can wait for its callback.
  const own = `const seen = []; const step = async (n) => { seen.push("s" + n); await null; seen.push("e" + n); if (n === 2) throw new Error("two"); };
    const list = { async forEach(f) { for (const n of [1, 2]) { await f(n); seen.push("w" + n); } } };
    try { await list.forEach(async (n) => { await step(n) }) } catch (error) { seen.push(error.message) }
    return seen`;
  expect((await run(own)).value).toEqual(["s1", "e1", "w1", "s2", "e2", "two"]);
});

test("the functions around a dropped value change nothing else", async () => {
  const code = `"use strict"; // a comment
    const got = []
    ;[1, 2].forEach(function (n, at) { got.push(this.k, n, at) }, { k: "k" })
    new Map([[1, 2]]).forEach((value, key) => got.push(value, key))
    got.push(1), got.push(2)
    got.at(0)?.at(0)
    for (const n of [3]) got.push(n)
    if (got.length) got.push(4) /* a */ ; else got.push(5)
    ;(function () { got.push(typeof this) })()
    return got`;
  expect((await run(code)).value).toEqual(["k", 1, 0, "k", 2, 1, 2, 1, 1, 2, 3, 4, "undefined"]);
  expect((await run("typedmark.echo(1)\n\nnull.x")).error).toMatchObject({ name: "TypeError", line: 3 });
});

test("a name that is no operation is an error, also a name of each object", async () => {
  for (const name of ["none", "constructor", "__proto__", "toString", "hasOwnProperty", "prototype"]) {
    expect((await run(`return typedmark[${JSON.stringify(name)}]()`)).error?.message).toStartWith(`typedmark has no operation ${name}`);
  }
  expect((await run("return await typedmark === typedmark")).value).toBe(true);
  expect((await run("typedmark.other = 1; return typedmark.other(1)")).value).toEqual([1]);
});

test("the log comes back, up to a limit", async () => {
  expect((await run("console.log('a\\0b\\n', '😀')")).logs).toEqual(["a\0b\n 😀"]);
  expect((await run("console.log('a', { b: 1n }); console.error(new TypeError('no')); throw 1")).logs).toEqual(['a {"b":1}', "TypeError: no"]);
  const sandbox = limited({ logLines: 3, log: 20 });
  const full = "(the log is full, so the rest is left out)";
  expect((await run("for (let i = 0; i < 9999; i++) console.log(i); return 1", { sandbox })).logs).toEqual(["0", "1", "2", full]);
  expect(await run("console.log('x'.repeat(1e7)); console.log(1); return 1", { sandbox })).toEqual({ value: 1, error: undefined, logs: [full] });
});

test("the code has a time limit, and nothing gets around it", async () => {
  const sandbox = limited({ time: 200 });
  const loops = [
    "for (;;);",
    "for (;;) try { for (;;); } catch {}",
    "const again = () => Promise.resolve().then(again); await again()",
    "return /^(a+)+$/.test('a'.repeat(50) + 'b')",
    "for (;;) typedmark.echo(1)",
    // QuickJS does not look at the time inside of these, so only the end of the process helps.
    "return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1)",
    "return { toJSON() { for (;;); } }",
  ];
  for (const code of loops) {
    const start = performance.now();
    expect((await run(`console.log('kept'); ${code}`, { sandbox })).error?.message, code).toBe(
      "The code ran longer than 0.2 s, without the time of the operations",
    );
    expect(performance.now() - start).toBeLessThan(5_000);
  }
  expect(await run("return 1", { sandbox })).toMatchObject({ value: 1 });
});

test("the preparation of the sandbox is no time of the code", async () => {
  // QuickJS asks for the time in the first lines of the preparation already.
  const sandbox = limited({ time: 0 });
  expect(await run("return 1", { sandbox })).toMatchObject({ value: 1, error: undefined });
  expect((await run("for (;;);", { sandbox })).error?.name).toBe("TimeLimit");
});

test("the time of an operation does not count for the code, and an operation is never stopped", async () => {
  const sandbox = limited({ time: 200 });
  let done = 0;
  const call: Call = () => {
    // Longer than the time limit together with the time after which the process is ended.
    busy(1_500);
    done++;
    return '{"value":1}';
  };
  expect((await run("return typedmark.echo() + typedmark.other()", { sandbox, call })).value).toBe(2);
  expect(done).toBe(2);
});

test("the operations have a time limit together, and the last one still ends", async () => {
  const sandbox = limited({ operations: 300 });
  let done = 0;
  const call: Call = () => {
    busy(200);
    done++;
    return '{"value":1}';
  };
  const { error } = await run("for (;;) try { typedmark.echo() } catch {}", { sandbox, call });
  expect(error?.message).toContain("no further one starts");
  expect(done).toBe(2);
});

test("the code has limits for memory, stack, length, values, and result", async () => {
  const sandbox = limited({ memory: 8 * 1024 * 1024 });
  expect((await run("const a = []; for (;;) a.push({})", { sandbox })).error?.message).toContain("memory");
  expect((await run("const f = () => f() + 1; f()")).error?.message).toContain("stack");
  expect((await run("return JSON.parse('['.repeat(1e6))")).error?.message).toContain("stack");
  expect((await run(`return 1 //${" ".repeat(LIMITS.code)}`)).error?.message).toContain("the limit is 100000");
  expect((await run("typedmark.echo('x'.repeat(1e6))")).error?.message).toContain("the limit is 1000000");
  expect((await run("return 'x'.repeat(200000)")).error?.message).toStartWith("The result has 200002 characters of JSON, and the limit is 100000. Return less");
  expect((await run("return 1")).value).toBe(1);
});

test("an error has the limit of a result", async () => {
  const large = [
    "throw new Error('mm' + 'x'.repeat(3e6))",
    "throw 'mm' + 'x'.repeat(3e6)",
    "throw Object.assign(new Error('mm'), { name: 'n'.repeat(1e6) })",
    "throw Object.assign(new Error('mm'), { rule_id: 'r'.repeat(1e6) })",
    "throw Object.assign(new Error('mm'), { paths: Array(1e5).fill('p') })",
    // Six characters of JSON for each one.
    "throw new Error('mm' + '\\u0001'.repeat(30000))",
    "throw new Error('mm' + 'x'.repeat(5e7))",
  ];
  for (const code of large) {
    const { error } = await run(code);
    expect([code, error]).toEqual([
      code,
      {
        name: "ResultLimit",
        message: expect.stringMatching(/^The error has more than 100000 characters.* It starts with: mm/su),
        ...(code.includes("throw 'mm") ? {} : { line: 1 }),
      },
    ]);
    expect(JSON.stringify(error).length).toBeLessThan(5_000);
  }
  expect((await run("throw new Error('x'.repeat(90000))")).error?.message).toHaveLength(90_000);
  expect((await run("throw Object.assign(new Error('a'), { rule_id: 5, paths: 'p' })")).error).toEqual({ name: "Error", message: "a", line: 1 });
});

test("a process that ended between two codes is replaced, and one that ends in a code is an error", async () => {
  const sandbox = limited({});
  const pids = () => {
    const list =
      process.platform === "win32"
        ? [
            "powershell",
            "-NoProfile",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='bun.exe'" | ? CommandLine -match sandbox-process).ProcessId`,
          ]
        : ["pgrep", "-P", `${process.pid}`, "-f", "sandbox-process"];
    return Bun.spawnSync(list).stdout.toString().trim().split(/\s+/u).filter(Boolean).map(Number);
  };
  const others = new Set(pids());
  await run("return 1", { sandbox });
  const kill = () =>
    pids()
      .filter((pid) => !others.has(pid))
      .forEach((pid) => process.kill(pid, "SIGKILL"));
  kill();
  expect((await run("return 2", { sandbox })).value).toBe(2);
  // The answer goes to a process that is gone, and is longer than what a pipe takes at once.
  const call: Call = () => {
    kill();
    return JSON.stringify({ value: "x".repeat(5_000_000) });
  };
  expect(await run("return typedmark.echo().length", { sandbox, call }).catch((error) => error)).toMatchObject({
    message: expect.stringContaining("The process of the sandbox ended"),
  });
  expect((await run("return 3", { sandbox })).value).toBe(3);
});

test("an answer of an operation can be large", async () => {
  const call: Call = () => JSON.stringify({ value: Array.from({ length: 60_000 }, (_, index) => ({ path: `Notes/${index}.md`, message: "x".repeat(100) })) });
  expect((await run("return typedmark.echo().filter(({ path }) => path.endsWith('/7.md')).length", { call })).value).toBe(1);
});

test("a signal stops the code between two operations", async () => {
  const controller = new AbortController();
  let calls = 0;
  const call: Call = () => {
    if (++calls === 3) controller.abort();
    return "{}";
  };
  expect(await shared.run({ code: "for (;;) typedmark.echo()", operations: ["echo"], call, signal: controller.signal })).toBeUndefined();
  expect(calls).toBe(3);
});

test("an error of this process goes on, and ends the code", async () => {
  const call: Call = () => {
    throw new Error("defect");
  };
  const failure = await run("try { typedmark.echo() } catch {} return 1", { call }).catch((error) => error);
  expect(failure).toMatchObject({ message: "defect" });
  expect((await run("return 1")).value).toBe(1);
});
