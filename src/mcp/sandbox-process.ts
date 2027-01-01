import { readSync, writeSync } from "node:fs";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten-core";
import { DROPPED, withDropped } from "./dropped-promises";
import { LineSplitter } from "./lines";
import type { CodeError, Limits } from "./sandbox";

/*
 * The process behind `sandbox.ts`. Each line of standard input is a code to run, or the answer to a
 * call that it made. Reading waits, so an operation looks like a normal function to the code.
 */

/** Nothing but messages may reach standard output. */
console.log = console.error;

/** `sandbox.ts` starts this process with `--expose-gc`, which Node and Bun both have. */
const { gc: collectGarbage } = globalThis as { gc?: () => void };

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
  try {
    for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at);
  } catch {
    // The server is gone.
    process.exit();
  }
}

/**
 * Runs in the sandbox before the code, and gives it `typedmark` and `console`. Nothing else of this
 * process is there. The code can change each object of the sandbox, so the server trusts none of it,
 * and these functions take what they need before the code starts.
 *
 * A JSON text has no place for a bigint or for undefined. So the values that go to an operation have a
 * letter before each text: "s" for a text, "n" for the digits of a bigint, and "u" for undefined.
 */
const PRELUDE = `(names, givenLimit, resultLimit, call, log) => {
  "use strict";
  const { parse, stringify } = JSON;
  const { apply } = Reflect;
  const { create, keys, setPrototypeOf, fromEntries } = Object;
  const { isArray } = Array;
  const { isFinite, isSafeInteger } = Number;
  const { then } = Promise.prototype;
  const { slice } = String.prototype;
  const { toISOString } = Date.prototype;
  const [AnyError, AnyPromise, AnySet, AnyMap, AnyDate, AnyRegExp, Text, Numeric] = [Error, Promise, Set, Map, Date, RegExp, String, Number];
  const AsyncFunction = (async () => {}).constructor;
  const boxes = [String, Number, Boolean, BigInt].map((type) => [type, type.prototype.valueOf]);
  /** The value inside of an object such as new String("a"). JSON would unwrap it too late, after the letter is there. */
  const unboxed = (value) => {
    if (value === null || typeof value !== "object") return value;
    for (let index = 0; index < 4; index++) if (value instanceof boxes[index][0]) return apply(boxes[index][1], value, []);
    return value;
  };
  const LOST = "A promise is no data. Put await before it";
  const marked = (raw, depth) => {
    const value = unboxed(raw);
    const kind = typeof value;
    if (kind === "string") return "s" + value;
    if (kind === "bigint") return "n" + value;
    if (kind === "undefined") return "u";
    if (kind === "function" || kind === "symbol") throw new TypeError("A " + kind + " is no data");
    if (kind === "number" && !isFinite(value)) throw new TypeError(value + " is no value that a note can have");
    if (kind !== "object" || value === null) return value;
    if (value instanceof AnyPromise) throw new TypeError(LOST);
    if (value instanceof AnyDate) {
      if (!isFinite(+value)) throw new TypeError("This Date is invalid, so it is no value");
      const text = apply(toISOString, value, []);
      throw new TypeError("A Date is no value, because a field has a date or a time as text. Give the text, such as " + apply(slice, text, [0, 10]) + " or " + text);
    }
    if (value instanceof AnyRegExp) throw new TypeError("A regular expression is no data. Give its text");
    if (depth > 100) throw new TypeError("A value holds itself, or has more than 100 levels");
    if (isArray(value)) {
      // Without a prototype, so that no toJSON and no setter of the code is asked.
      const list = setPrototypeOf([], null);
      for (let index = 0; index < value.length; index++) list[index] = marked(value[index], depth + 1);
      return list;
    }
    if (value instanceof AnySet) return marked([...value], depth + 1);
    if (value instanceof AnyMap) return marked(fromEntries(value), depth + 1);
    if (typeof value.toJSON === "function") return marked(value.toJSON(""), depth + 1);
    const object = create(null);
    const fields = keys(value);
    for (let index = 0; index < fields.length; index++) object[fields[index]] = marked(value[fields[index]], depth + 1);
    return object;
  };
  const shown = (_, raw) => {
    const value = unboxed(raw);
    if (typeof value === "bigint") return isSafeInteger(Numeric(value)) ? Numeric(value) : Text(value);
    if (typeof value === "number" && !isFinite(value)) return Text(value);
    if (value instanceof AnyPromise) throw new TypeError(LOST);
    if (value instanceof AnySet) return [...value];
    if (value instanceof AnyMap) return fromEntries(value);
    return value;
  };
  const operations = create(null);
  for (const operation of parse(names))
    operations[operation] = (...values) => {
      const text = stringify(marked(values, 0));
      if (text.length > givenLimit) throw new RangeError("The values for " + operation + " have " + text.length + " characters, and the limit is " + givenLimit);
      const { value, error } = parse(call(operation, text));
      if (!error) return value;
      const failure = new AnyError(error.message);
      for (const key of keys(error)) failure[key] = error[key];
      throw failure;
    };
  const known = keys(operations).join(", ");
  globalThis.typedmark = new Proxy(Object.freeze(operations), {
    get(target, name) {
      if (typeof name === "string" && name in target) return target[name];
      // These are asked for by await and by JSON.
      if (typeof name === "symbol" || name === "then" || name === "toJSON") return undefined;
      throw new TypeError("typedmark has no operation " + name + ". It has " + known);
    },
  });
  const show = (value) => {
    try {
      if (value instanceof AnyError) return value.name + ": " + value.message;
      return typeof value === "string" ? value : (stringify(value, shown) ?? Text(value));
    } catch (error) {
      return "(a value that cannot be shown)";
    }
  };
  // As JSON, because a NUL character would end the text on its way out.
  const line = (...values) => void log(stringify(values.map(show).join(" ")));
  globalThis.console = { log: line, info: line, warn: line, error: line, debug: line };
  /** What the code threw, as JSON. The limit of the result counts here too. */
  const explain = (error, before = "") => {
    try {
      const about = { message: before + show(error) };
      let size = 0;
      if (error instanceof AnyError) {
        about.message = before + Text(error.message);
        about.name = Text(error.name);
        if (typeof error.rule_id === "string") about.rule_id = error.rule_id;
        if (isArray(error.paths)) {
          about.paths = [];
          for (let index = 0; index < error.paths.length && size <= resultLimit; index++) size += (about.paths[index] = Text(error.paths[index])).length;
        }
      }
      const at = error instanceof AnyError && /\\bcode\\.js:(\\d+)/.exec(error.stack);
      if (at) about.line = Numeric(at[1]);
      size += about.message.length + (about.name ?? "").length + (about.rule_id ?? "").length;
      // The first look saves the memory for the JSON of a text that is far too long.
      const text = size > resultLimit ? undefined : stringify(about);
      if (text !== undefined && text.length <= resultLimit) return text;
      const message = "The error has more than " + resultLimit + " characters, and that is the limit. Throw a shorter one. It starts with: " + apply(slice, about.message, [0, 500]);
      return stringify({ message, name: "ResultLimit", line: about.line });
    } catch {
      return stringify({ message: "The code threw an error that cannot be shown" });
    }
  };
  /** The first failure that nobody waited for, and how many there are. */
  let lost, count = 0;
  const failed = (error) => {
    if (!count++) lost = error;
  };
  const watch = (value) => {
    if (value instanceof AnyPromise) apply(then, value, [undefined, failed]);
    return value;
  };
  const dropped = (value) => {
    if (isArray(value)) for (let index = 0; index < value.length; index++) watch(value[index]);
    return watch(value);
  };
  dropped.each = (callback) =>
    callback instanceof AsyncFunction
      ? function (...values) {
          return watch(apply(callback, this, values));
        }
      : callback;
  return {
    dropped,
    explain: (error) => explain(error),
    lost: () => (count ? explain(lost, (count > 1 ? count + " promises" : "A promise") + " failed, and the code did not wait there. Put await before the call, and use for...of and not forEach. The reason: ") : ""),
    result: (value) => stringify(value, shown) ?? "",
  };
}`;

type Tools = [result: QuickJSHandle, explain: QuickJSHandle, lost: QuickJSHandle, dropped: QuickJSHandle];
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
    const length = lengthOf(context, line);
    const full = ++logged > limits.logLines || length > rest;
    if (full) logged = limits.logLines + 1;
    rest -= length;
    send("log", full ? JSON.stringify("(the log is full, so the rest is left out)") : context.getString(line));
  });
  const fail = (error: CodeError, kind = "fail") => send(kind, JSON.stringify(error));
  const names = context.newString(JSON.stringify(operations));
  const prelude = context.unwrapResult(context.evalCode(PRELUDE, "prelude.js"));
  const [given, most] = [context.newNumber(limits.given), context.newNumber(limits.result)];
  const tools = context.unwrapResult(context.callFunction(prelude, context.undefined, names, given, most, call, log));
  const [result, explain, lost, dropped] = ["result", "explain", "lost", "dropped"].map((name) => context.getProp(tools, name)) as Tools;
  // The time of the code starts here. On a busy machine, the preparation alone can take longer than a short limit.
  send("start");
  const from = performance.now();
  let [waited, late] = [0, false];
  runtime.setInterruptHandler(() => (late ||= performance.now() - from - waited > limits.time));
  const explained = (error: QuickJSHandle) => {
    if (late) return send("late");
    const about = context.callFunction(explain, context.undefined, error);
    if (about.error) return late ? send("late") : fail({ message: "The code used all of its memory" });
    sendError(about.value);
  };
  // The code can change what this text comes from, so its length counts here once more.
  const sendError = (text: QuickJSHandle, kind = "fail") =>
    lengthOf(context, text) > limits.result ? fail({ message: "The error is too long", name: "ResultLimit" }, kind) : send(kind, context.getString(text));

  // The code stays on its lines, and a comment can end it.
  const body = context.evalCode(`(async (${DROPPED}) => {${withDropped(code)}\n})`, "code.js");
  if (body.error) return explained(body.error);
  const promise = context.callFunction(body.value, context.undefined, dropped);
  if (promise.error) return explained(promise.error);
  const jobs = runtime.executePendingJobs();
  if (jobs.error) return explained(jobs.error);
  const state = context.getPromiseState(promise.value);
  if (late) return send("late");
  if (state.type === "rejected") return explained(state.error);
  if (state.type === "pending") return fail({ message: "The code waits for a promise that nothing resolves. The sandbox has no timers and no network" });
  const text = context.callFunction(result, context.undefined, state.value);
  if (text.error) return explained(text.error);
  const failure = context.callFunction(lost, context.undefined);
  if (failure.error) return explained(failure.error);
  const length = lengthOf(context, text.value);
  if (length > limits.result) {
    const message = `The result has ${length} characters of JSON, and the limit is ${limits.result}. Return less: filter, count, or take only the fields that you need`;
    return fail({ message, name: "ResultLimit" });
  }
  // The code can still have waited for this promise later, so its result counts.
  if (lengthOf(context, failure.value)) sendError(failure.value, "lost");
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
  collectGarbage?.();
}
