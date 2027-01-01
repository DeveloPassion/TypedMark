import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { SANDBOX } from "../program";
import { LineSplitter, TOO_LONG } from "./lines";

/*
 * Runs the code of a caller in QuickJS, in a process of its own. QuickJS asks only between its
 * instructions whether it must stop, so one call such as `indexOf` on a huge array-like object never
 * ends, and nothing in this process could end it. A process can be ended at each moment.
 *
 * The engine stays here. It answers each call of the code in one piece, and the code waits for it.
 * So the end of the sandbox never falls into an operation, and a write is complete or not started.
 */

export interface Limits {
  /** Characters of the code. */
  code: number;
  /** Milliseconds that the code itself can run, without the operations. */
  time: number;
  /** Milliseconds of all operations together. After them, no further one starts. */
  operations: number;
  /** Bytes. */
  memory: number;
  stack: number;
  /** Characters of the JSON that one call of an operation gives and gets. */
  given: number;
  answer: number;
  /** Characters of the JSON of the result. */
  result: number;
  /** Lines of the log, and their characters together. */
  logLines: number;
  log: number;
}
export const LIMITS: Limits = {
  code: 100_000,
  time: 10_000,
  operations: 60_000,
  memory: 128 * 1024 * 1024,
  stack: 512 * 1024,
  given: 1_000_000,
  answer: 10_000_000,
  result: 100_000,
  logLines: 100,
  log: 10_000,
};
/** The sandbox stops itself at its time limit. This is how much later it is ended when it does not. */
const GRACE = 1_000;
/** A slow machine can need some seconds to start a process. */
const START = 30_000;

/** What went wrong in the code, for its author. */
export interface CodeError {
  message: string;
  name?: string;
  rule_id?: string;
  paths?: string[];
  /** The line of the code. */
  line?: number;
}
export interface Outcome {
  /** The JSON of what the code returned. Absent when it returned nothing. */
  value?: string;
  error?: CodeError;
  /** The first promise that failed at a place where the code did not wait for it. The code can still have waited later. */
  lost?: CodeError;
  logs: string[];
}
export interface CodeRun {
  code: string;
  /** The names of the functions of `typedmark`. */
  operations: readonly string[];
  /** The answer to one call as JSON on one line: `{ value }` or `{ error }`. An error that it throws ends the code. */
  call: (operation: string, given: string) => string;
  signal: AbortSignal;
}

type Ending = "late" | "ended" | "cancelled";

/** One process with the sandbox. It runs one code after the other, each in a new QuickJS. */
class SandboxProcess {
  readonly #lines: string[] = [];
  #ended = false;
  #wake = () => {};
  readonly #child = spawn(process.execPath, ["--expose-gc", SANDBOX], {
    // Bun reads settings from the folder where it starts, and that one can belong to anybody.
    cwd: dirname(SANDBOX),
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  readonly #exited = new Promise<void>((resolve) => {
    this.#child.once("exit", () => resolve());
    // It did not start. Then there is no exit.
    this.#child.once("error", () => resolve());
  });

  constructor() {
    // A process that ended takes nothing any more. `next` says so, and nothing else has to.
    this.#child.stdin.on("error", () => {});
    void this.#read();
  }
  async #read(): Promise<void> {
    const lines = new LineSplitter(Number.POSITIVE_INFINITY);
    try {
      for await (const chunk of this.#child.stdout)
        for (const line of lines.push(chunk)) {
          if (line !== TOO_LONG) this.#lines.push(Buffer.from(line).toString("utf8"));
          this.#wake();
        }
    } catch {
      // A pipe that breaks is the end of the process too.
    } finally {
      this.#ended = true;
      this.#wake();
    }
  }

  send(line: string): void {
    this.#child.stdin.write(`${line}\n`);
  }

  /** The next message, or why there is none. */
  async next(time: number, signal: AbortSignal): Promise<{ kind: string; text: string } | Ending> {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      this.#wake();
    }, time);
    const wake = () => this.#wake();
    signal.addEventListener("abort", wake);
    try {
      for (;;) {
        if (signal.aborted) return "cancelled";
        const line = this.#lines.shift();
        if (line !== undefined) {
          const space = line.indexOf(" ");
          return { kind: line.slice(0, space), text: line.slice(space + 1) };
        }
        if (this.#ended) return "ended";
        if (late) return "late";
        await new Promise<void>((resolve) => (this.#wake = resolve));
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
    }
  }

  get alive(): boolean {
    return !this.#ended && this.#child.exitCode === null && this.#child.signalCode === null;
  }

  /** Kills the process, and says how it ended. */
  async end(): Promise<string> {
    this.#child.kill("SIGKILL");
    await this.#exited;
    return `exit code ${this.#child.exitCode}, signal ${this.#child.signalCode}`;
  }
}

export class Sandbox {
  #idle: SandboxProcess | undefined;
  constructor(readonly limits: Limits = LIMITS) {}

  /** Run a code to its end. Undefined when `signal` stopped it. */
  async run({ code, operations, call, signal }: CodeRun): Promise<Outcome | undefined> {
    const { limits } = this;
    const logs: string[] = [];
    if (code.length > limits.code) return { error: { message: `The code has ${code.length} characters, and the limit is ${limits.code}` }, logs };
    const seconds = (time: number) => `${time / 1000} s`;
    const tooSlow = { message: `The code ran longer than ${seconds(limits.time)}, without the time of the operations`, name: "TimeLimit" };
    const idle = this.#idle?.alive ? this.#idle : undefined;
    const sandbox = idle ?? new SandboxProcess();
    this.#idle = undefined;
    let [started, used, worked] = [false, 0, 0];
    let ended = false;
    let lost: CodeError | undefined;
    try {
      sandbox.send(JSON.stringify({ code, operations, limits }));
      for (;;) {
        const from = performance.now();
        const message = await sandbox.next(started ? Math.max(limits.time + GRACE - used, 0) : START, signal);
        if (started) used += performance.now() - from;
        if (message === "cancelled") return undefined;
        if (message === "late" && started) return { error: tooSlow, logs };
        // An idle process can end at each moment. Its code did not start, so another process can run it.
        if (message === "ended" && !started && idle) return await this.run({ code, operations, call, signal });
        if (typeof message === "string") throw new Error(`The process of the sandbox ${started ? "ended" : "did not start"} (${await sandbox.end()})`);
        const { kind, text } = message;
        if (kind === "start") started = true;
        else if (kind === "log") logs.push(JSON.parse(text));
        else if (kind === "lost") lost = JSON.parse(text);
        else if (kind === "call") {
          if (worked > limits.operations) {
            const spent = `The operations of this code took ${seconds(Math.round(worked))}, and after ${seconds(limits.operations)} no further one starts`;
            return { error: { message: `${spent}. Do the rest in another call`, name: "TimeLimit" }, logs };
          }
          // The input of the server gets a turn, so that no operation starts after a cancellation or the end of the input.
          await new Promise((resolve) => setImmediate(resolve));
          if (signal.aborted) return undefined;
          const { operation, given } = JSON.parse(text) as { operation: string; given: string };
          const begin = performance.now();
          const answer = call(operation, given);
          worked += performance.now() - begin;
          sandbox.send(answer);
        } else {
          ended = true;
          if (kind === "late") return { error: tooSlow, logs };
          return kind === "done" ? { ...(text ? { value: text } : {}), ...(lost ? { lost } : {}), logs } : { error: JSON.parse(text), logs };
        }
      }
    } finally {
      if (ended) this.#idle = sandbox;
      else sandbox.end();
    }
  }

  /** End the process that waits for the next code. */
  close(): void {
    this.#idle?.end();
    this.#idle = undefined;
  }
}
