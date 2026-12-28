import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LineSplitter, TOO_LONG } from "../src/mcp/lines";
import { PROTOCOL_VERSIONS, protocolHandler, type Answer, type Tool } from "../src/mcp/protocol";
import { MESSAGE_LIMIT, serveMcp } from "../src/mcp/server";
import { WORK } from "../src/work-folder";
import { cleanUp, collection, schemaDirectory } from "./mcp-fixture";

afterEach(cleanUp);

const META = "io.modelcontextprotocol";
const current = { _meta: { [`${META}/protocolVersion`]: "2026-07-28", [`${META}/clientCapabilities`]: {} } };
const echo: Tool = {
  definition: { name: "echo", title: "Echo", description: "Echoes.", inputSchema: { type: "object" }, annotations: {} },
  call: async (args) => {
    if (args.fail) throw new Error("defect", { cause: new Error("the cause") });
    return { content: [{ type: "text", text: JSON.stringify(args) }], structuredContent: args };
  },
};
function handler() {
  const logged: string[] = [];
  const handle = protocolHandler([echo], "Instructions.", (text) => logged.push(text));
  const ask = (method: string, params?: unknown, id: unknown = 1) => handle({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
  return { handle, ask, logged };
}
const start = (protocolVersion: string) => ({ protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" } });

test("initialize gives the version of the client, or else the latest one with a session", async () => {
  for (const version of ["2025-11-25", "2025-06-18", "2024-11-05"]) {
    const { result } = (await handler().ask("initialize", start(version)))!;
    expect(result).toEqual({
      protocolVersion: version,
      capabilities: { tools: {} },
      serverInfo: { name: "typedmark", title: "TypedMark", version: expect.any(String) },
      instructions: "Instructions.",
    });
  }
  for (const version of ["2025-03-26", "2026-07-28", "1900-01-01"])
    expect((await handler().ask("initialize", start(version)))?.result?.protocolVersion).toBe("2025-11-25");
  expect((await handler().ask("initialize", {}))?.error?.code).toBe(-32602);
});

test("after initialize, a request needs no version", async () => {
  const { ask, handle } = handler();
  expect((await ask("tools/list", {}))?.error?.code).toBe(-32602);
  expect((await ask("ping"))?.result).toEqual({});
  await ask("initialize", start("2025-06-18"));
  expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
  expect((await ask("tools/list"))?.result).toEqual({ tools: [echo.definition] });
  expect((await ask("tools/call", { name: "echo", arguments: { a: 1 }, _meta: { progressToken: 1 } }))?.result).toEqual({
    content: [{ type: "text", text: '{"a":1}' }],
    structuredContent: { a: 1 },
  });
  expect((await ask("ping", { _meta: { progressToken: 1 } }))?.result).toEqual({});
});

test("without a session, each request names its version", async () => {
  const { ask } = handler();
  const _meta = { [`${META}/serverInfo`]: { name: "typedmark", title: "TypedMark", version: expect.any(String) } };
  expect((await ask("server/discover", current))?.result).toEqual({
    resultType: "complete",
    supportedVersions: PROTOCOL_VERSIONS,
    capabilities: { tools: {} },
    instructions: "Instructions.",
    ttlMs: 0,
    cacheScope: "private",
    _meta,
  });
  expect((await ask("tools/list", current))?.result).toEqual({ resultType: "complete", tools: [echo.definition], ttlMs: 0, cacheScope: "private", _meta });
  expect((await ask("tools/call", { ...current, name: "echo" }))?.result).toEqual({
    resultType: "complete",
    content: [{ type: "text", text: "{}" }],
    structuredContent: {},
    _meta,
  });
  expect((await ask("ping", current))?.error?.code).toBe(-32601);
  expect((await ask("none", current))?.error?.code).toBe(-32601);
  const newer = { _meta: { ...current._meta, [`${META}/protocolVersion`]: "2099-01-01" } };
  expect((await ask("tools/list", newer))?.error).toEqual({
    code: -32022,
    message: "Unsupported protocol version",
    data: { supported: PROTOCOL_VERSIONS, requested: "2099-01-01" },
  });
  // The version decides which methods there are, so it counts before the method.
  for (const method of ["none", "ping", "server/discover"]) expect((await ask(method, newer))?.error?.code).toBe(-32022);
  expect((await ask("tools/list", { _meta: { [`${META}/protocolVersion`]: "2026-07-28" } }))?.error?.code).toBe(-32602);
  expect((await ask("tools/list", { _meta: { [`${META}/protocolVersion`]: 1 } }))?.error?.code).toBe(-32602);
  expect((await ask("server/discover"))?.error?.code).toBe(-32602);
});

test("a wrong message gets the right error, and a notification none", async () => {
  const { ask, handle } = handler();
  await ask("initialize", start("2025-11-25"));
  const code = async (message: unknown) => {
    const answer = await handle(message);
    return [answer?.error?.code, answer?.id];
  };
  expect(await code([])).toEqual([-32600, undefined]);
  expect(await code([{ jsonrpc: "2.0", id: 1, method: "ping" }])).toEqual([-32600, undefined]);
  for (const message of [null, 1, "text"]) expect(await code(message)).toEqual([-32600, undefined]);
  expect(await code({ id: 1, method: "ping" })).toEqual([-32600, 1]);
  expect(await code({ jsonrpc: "2.0", id: "a" })).toEqual([-32600, "a"]);
  for (const id of [null, 1.5, {}, true]) expect(await code({ jsonrpc: "2.0", id, method: "ping" })).toEqual([-32600, undefined]);
  expect(await code({ jsonrpc: "2.0", id: 1, method: "ping", params: [] })).toEqual([-32602, 1]);
  for (const method of ["resources/list", "subscriptions/listen", "constructor", "__proto__", "toString"])
    expect(await code({ jsonrpc: "2.0", id: 1, method })).toEqual([-32601, 1]);
  for (const params of [{}, { name: "none" }, { name: "constructor" }, { name: 1 }, { name: "echo", arguments: [] }, { name: "echo", arguments: null }])
    expect(await code({ jsonrpc: "2.0", id: 1, method: "tools/call", params })).toEqual([-32602, 1]);
  expect(await code({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor: "next" } })).toEqual([-32602, 1]);
  for (const message of [{ method: "notifications/none" }, { method: "tools/call", params: { name: "echo" } }, { id: 9, result: {} }])
    expect(await handle({ jsonrpc: "2.0", ...message })).toBeUndefined();
});

test("a defect is an error with its stack in the log, and the server goes on", async () => {
  const { ask, logged } = handler();
  await ask("initialize", start("2025-11-25"));
  expect((await ask("tools/call", { name: "echo", arguments: { fail: true } }))?.error).toEqual({ code: -32603, message: "defect" });
  expect(logged[0]).toMatch(/Error: defect\n +at .*\nCaused by: Error: the cause/su);
  expect((await ask("ping"))?.result).toEqual({});
});

test("lines come out whole, wherever the chunks end", () => {
  const text = '{"a":"é😀"}\r\n\n{"b":1}\nrest';
  const bytes = Buffer.from(text);
  for (const size of [1, 2, 3, 5, 100]) {
    const splitter = new LineSplitter(100);
    const lines: string[] = [];
    // One buffer for every chunk, as a reader can have.
    const chunk = Buffer.alloc(size);
    const add = (line: Uint8Array | typeof TOO_LONG) => lines.push(line === TOO_LONG ? "too long" : Buffer.from(line).toString());
    for (let at = 0; at < bytes.length; at += size) for (const line of splitter.push(chunk.subarray(0, bytes.copy(chunk, 0, at)))) add(line);
    // The rest has no line feed, so it is no message yet.
    expect(lines).toEqual(text.split("\n").slice(0, -1));
  }
  const short = new LineSplitter(3);
  expect([...short.push(Buffer.from("abcd")), ...short.push(Buffer.from("ef\nabc\n"))].map((line) => (line === TOO_LONG ? 0 : line.length))).toEqual([0, 3]);
});

/** The server on chunks of a test. The input ends when this many answers are there, or at once. */
async function conversation(chunks: Array<string | Uint8Array | (() => void | Promise<void>)>, expected = 0, root = collection(), writes = false) {
  const answers: Answer[] = [];
  const logged: string[] = [];
  let ended = 0;
  async function* input() {
    for (const chunk of chunks)
      if (typeof chunk === "function") await chunk();
      else yield Buffer.from(chunk as string);
    while (answers.length < expected) await Bun.sleep(5);
    ended = performance.now();
  }
  const write = async (text: string) => {
    expect(text.indexOf("\n")).toBe(text.length - 1);
    answers.push(JSON.parse(text));
  };
  await serveMcp({ collectionRoot: root, schemaDirectory, writes }, { input: input(), write, log: (text) => logged.push(text) });
  return { answers, logged, took: performance.now() - ended };
}
const line = (message: unknown) => `${JSON.stringify(message)}\n`;
const call = (id: number, code: string) => line({ jsonrpc: "2.0", id, method: "tools/call", params: { ...current, name: "execute", arguments: { code } } });

test("the server answers in order, also after lines that are no message", async () => {
  const { answers } = await conversation(
    [
      call(1, "return typedmark.describe().name + 'é😀'").slice(0, 40),
      call(1, "return typedmark.describe().name + 'é😀'").slice(40),
      "\n  \r\nnot json\n",
      Buffer.from([0x22, 0xff, 0x22, 10]),
      "x".repeat(MESSAGE_LIMIT),
      "x\n",
      `${call(2, "return 2")}${call(3, "return 3")}`,
      // Without its line feed, this is no message.
      line({ jsonrpc: "2.0", id: 4, method: "tools/list", params: current }).trimEnd(),
    ],
    6,
  );
  expect(answers.map(({ id, error }) => id ?? error!.code)).toEqual([1, -32700, -32700, -32700, 2, 3]);
  expect(answers[0]!.result).toMatchObject({ structuredContent: { result: "servingé😀" }, content: [{ text: '{"result":"servingé😀"}' }] });
  expect(answers[1]).not.toHaveProperty("id");
  expect(answers[3]!.error!.message).toContain("longer than");
});

test("a cancelled request gets no answer, whether it waits or runs", async () => {
  const cancel = (requestId: number) => line({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  const from = performance.now();
  const { answers } = await conversation(
    [call(1, "for (;;);") + call(2, "return 2") + call(3, "return 3"), () => Bun.sleep(500), cancel(2) + cancel(1) + cancel(9)],
    1,
  );
  expect(answers.map(({ id }) => id)).toEqual([3]);
  expect(performance.now() - from).toBeLessThan(8_000);
});

test("a ping gets its answer while a code runs", async () => {
  const ping = line({ jsonrpc: "2.0", id: "sign", method: "ping" });
  const { answers } = await conversation([call(1, "for (;;);"), () => Bun.sleep(500), ping], 1);
  expect(answers).toEqual([{ jsonrpc: "2.0", id: "sign", result: {} }]);
  const during = "for (let i = 0; i < 20; i++) typedmark.describe(); return 1";
  expect((await conversation([call(1, during), ping], 2)).answers.map(({ id }) => id)).toEqual(["sign", 1]);
});

test("the end of the input ends a code, and starts neither a request nor an operation", async () => {
  // Two seconds are what a client waits before it kills the server.
  expect((await conversation([call(1, "for (;;);") + call(2, "for (;;);"), () => Bun.sleep(300)])).took).toBeLessThan(2_000);
  const root = collection();
  const create = (name: string) => `for (let i = 0; i < 200; i++) typedmark.apply(typedmark.create("task", { values: { title: "${name}" + i } }).plan)`;
  const made = (name: string) => readdirSync(join(root, "Tasks")).filter((file) => file.startsWith(name)).length;
  const until = async () => {
    while (!made("A")) await Bun.sleep(5);
  };
  const { answers, logged, took } = await conversation([call(1, create("A")) + call(2, create("B")), until], 0, root, true);
  expect(answers).toEqual([]);
  expect(took).toBeLessThan(5_000);
  expect(made("A")).toBeLessThan(200);
  expect(made("B")).toBe(0);
  expect(logged.at(-1)).toContain("A request that gets no answer any more wrote Tasks/A0.md");
  // The last write is complete, and its lock is gone.
  expect(existsSync(join(root, WORK))).toBe(false);
});
