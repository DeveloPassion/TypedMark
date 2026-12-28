import { readSync, writeSync } from "node:fs";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten-core";
import { LineSplitter } from "./lines";
import type { CodeError, Limits } from "./sandbox";

/*
 * The process behind `sandbox.ts`. Each line of standard input is a code to run, or the answer to a
 * call that it made. Reading waits, so an operation looks like a normal function to the code.
 */

/** Nothing but messages may reach standard output. */
console.log = console.error;

const splitter = new LineSplitter(Number.POSITIVE_INFINITY);
const lines: string[] = [];
const chunk = Buffer.alloc(65_536);
/** The next line; undefined when the server is gone. */
function nextLine(): string | undefined {
  while (!lines.length) {
    let size = 0;
    try {
      size = readSync(0, chunk);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "EAGAIN") continue;
      // Windows gives the end of a pipe as an error.
      if (code !== "EOF" && code !== "EPIPE") throw error;
    }
    if (!size) return undefined;
    for (const line of splitter.push(chunk.subarray(0, size))) lines.push(Buffer.from(line as Uint8Array).toString("utf8"));
  }
  return lines.shift();
}
function send(kind: string, text = ""): void {
  const bytes = Buffer.from(`${kind} ${text}\n`);
  for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at);
}

/**
 * Runs in the sandbox before the code, and gives it `typedmark` and `console`. Nothing else of this
 * process is there. The code can change each object of the sandbox, so the server trusts none of it.
 *
 * A JSON text has no place for a bigint or for undefined. So the values that go to an operation have a
 * letter before each text: "s" for a text, "n" for the digits of a bigint, and "u" for undefined.
 */
const PRELUDE = `(names, limit, call, log) => {
  "use strict";
  const { parse, stringify } = JSON;
  const data = (value) => {
    if (value instanceof Promise) throw new TypeError("A promise is no data. Put await before it");
    if (value instanceof Set) return [...value];
    if (value instanceof Map) return Object.fromEntries(value);
    return value;
  };
  const given = (_, value) => {
    if (typeof value === "string") return "s" + value;
    if (typeof value === "bigint") return "n" + value;
    if (value === undefined) return "u";
    if (typeof value === "function" || typeof value === "symbol") throw new TypeError("A " + typeof value + " is no data");
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError(value + " is no value that a note can get here");
    return data(value);
  };
  const shown = (_, value) => {
    if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
    if (typeof value === "number" && !Number.isFinite(value)) return String(value);
    return data(value);
  };
  const operations = Object.create(null);
  for (const operation of parse(names))
    operations[operation] = (...values) => {
      const text = stringify(values, given);
      if (text.length > limit) throw new RangeError("The values for " + operation + " have " + text.length + " characters, and the limit is " + limit);
      const { value, error } = parse(call(operation, text));
      if (!error) return value;
      const { message, ...details } = error;
      throw Object.assign(new Error(message), details);
    };
  globalThis.typedmark = new Proxy(Object.freeze(operations), {
    get(target, name) {
      if (Object.hasOwn(target, name)) return target[name];
      // These are asked for by await and by JSON.
      if (typeof name === "symbol" || name === "then" || name === "toJSON") return undefined;
      throw new TypeError("typedmark has no operation " + name + ". It has " + Object.keys(target).join(", "));
    },
  });
  const show = (value) => {
    try {
      if (value instanceof Error) return value.name + ": " + value.message;
      return typeof value === "string" ? value : (stringify(value, shown) ?? String(value));
    } catch (error) {
      return "(a value that cannot be shown)";
    }
  };
  const line = (...values) => void log(values.map(show).join(" "));
  globalThis.console = { log: line, info: line, warn: line, error: line, debug: line };
  return {
    result: (value) => stringify(value, shown) ?? "",
    explain: (error) => {
      const about = { message: show(error) };
      try {
        if (error instanceof Error) {
          const at = /\\bcode\\.js:(\\d+)/.exec(error.stack);
          Object.assign(about, { message: String(error.message), name: String(error.name), rule_id: error.rule_id, paths: error.paths });
          if (at) about.line = Number(at[1]);
        }
        return stringify(about);
      } catch {
        return stringify({ message: "The code threw an error that cannot be shown" });
      }
    },
  };
}`;

interface Job {
  code: string;
  operations: string[];
  limits: Limits;
}

async function run({ code, operations, limits }: Job): Promise<void> {
  // A new module for each code: some errors of QuickJS leave its memory in a state that nobody can use or free.
  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(limits.memory);
  runtime.setMaxStackSize(limits.stack);
  const context = runtime.newContext();
  send("start");
  const from = performance.now();
  let [waited, late] = [0, false];
  runtime.setInterruptHandler(() => (late ||= performance.now() - from - waited > limits.time));

  const call = context.newFunction("call", (operation, given) => {
    const begin = performance.now();
    send("call", JSON.stringify({ operation: context.getString(operation), given: context.getString(given) }));
    const answer = nextLine();
    if (answer === undefined) process.exit();
    waited += performance.now() - begin;
    return context.newString(answer);
  });
  let [logged, rest] = [0, limits.log];
  const log = context.newFunction("log", (line) => {
    if (logged > limits.logLines) return;
    const full = ++logged > limits.logLines || lengthOf(context, line) > rest;
    if (full) logged = limits.logLines + 1;
    const text = full ? "(the log is full, so the rest is left out)" : context.getString(line);
    rest -= text.length;
    send("log", JSON.stringify(text));
  });
  const fail = (error: CodeError) => send("fail", JSON.stringify(error));
  const names = context.newString(JSON.stringify(operations));
  const prelude = context.unwrapResult(context.evalCode(PRELUDE, "prelude.js"));
  const tools = context.unwrapResult(context.callFunction(prelude, context.undefined, names, context.newNumber(limits.given), call, log));
  const [result, explain] = [context.getProp(tools, "result"), context.getProp(tools, "explain")];
  const explained = (error: QuickJSHandle) => {
    if (late) return send("late");
    const about = context.callFunction(explain, context.undefined, error);
    if (about.error) return late ? send("late") : fail({ message: "The code used all of its memory" });
    send("fail", context.getString(about.value));
  };

  // The code stays on its lines, and a comment can end it.
  const promise = context.evalCode(`(async () => {${code}\n})()`, "code.js");
  if (promise.error) return explained(promise.error);
  const jobs = runtime.executePendingJobs();
  if (jobs.error) return explained(jobs.error);
  const state = context.getPromiseState(promise.value);
  if (late) return send("late");
  if (state.type === "rejected") return explained(state.error);
  if (state.type === "pending") return fail({ message: "The code waits for a promise that nothing resolves. The sandbox has no timers and no network" });
  const text = context.callFunction(result, context.undefined, state.value);
  if (text.error) return explained(text.error);
  const length = lengthOf(context, text.value);
  if (length > limits.result) {
    const message = `The result has ${length} characters of JSON, and the limit is ${limits.result}. Return less: filter, count, or take only the fields that you need`;
    return fail({ message, name: "ResultLimit" });
  }
  send("done", context.getString(text.value));
}
/** The characters of a text in the sandbox, before it is copied. */
function lengthOf(context: QuickJSContext, text: QuickJSHandle): number {
  return context.getNumber(context.getProp(text, "length"));
}

for (let line = nextLine(); line !== undefined; line = nextLine()) {
  try {
    await run(JSON.parse(line));
  } catch (error) {
    // The code can use up the stack of this process too, for example with a JSON text of a million brackets.
    const stack = error instanceof RangeError;
    if (!stack) console.error(error);
    send("fail", JSON.stringify({ message: stack ? "The code needs more stack than the sandbox has" : `The sandbox failed: ${error}`, name: "SandboxError" }));
  }
  // The server has its answer already. The memory of a WebAssembly module goes away only with it.
  Bun.gc(true);
}
