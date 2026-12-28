import { OpenCollection } from "../open-collection";
import { SchemaRegistry } from "../schema-registry";
import { refuseLinkedRoot } from "../snapshot";
import { decodeUtf8 } from "../utf8";
import type { ServedCollection } from "./catalog";
import { LineSplitter, TOO_LONG } from "./lines";
import { cancelledBy, isPing, parseFailure, protocolHandler, requestId, type Answer, type RequestId } from "./protocol";
import { Sandbox } from "./sandbox";
import { INSTRUCTIONS, toolsOf } from "./tools";

/** The most bytes of one message. The code of `execute` is the only long part of one, and its limit is far below. */
export const MESSAGE_LIMIT = 4 * 1024 * 1024;

export interface Streams {
  input: AsyncIterable<Uint8Array>;
  /** Resolves when the text left. */
  write: (text: string) => Promise<void>;
  log: (text: string) => void;
}
const standard = (): Streams => ({
  input: Bun.stdin.stream(),
  // A client that is gone reads nothing any more. Its end of standard input ends the server.
  write: (text) => new Promise((resolve) => process.stdout.write(text, () => resolve())),
  log: (text) => console.error(text),
});

/**
 * Serve one collection to an MCP client: one JSON-RPC message on each line of standard input, and one
 * answer on each line of standard output. It ends when the input ends: an operation that runs comes
 * to its end, so no write stops in the middle, and nothing else starts.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio
 */
export async function serveMcp(served: Omit<ServedCollection, "open">, { input, write, log }: Streams = standard(), sandbox = new Sandbox()): Promise<void> {
  refuseLinkedRoot(served.collectionRoot);
  // A folder of schemas that cannot be used stops the server here, before a client waits for an answer.
  const collection: ServedCollection = { ...served, open: new OpenCollection(new SchemaRegistry(served.schemaDirectory)) };
  // A dependency that prints something must not break the messages.
  console.log = console.info = console.debug = console.error;
  process.stdout.on("error", () => {});
  const handle = protocolHandler(toolsOf(collection, sandbox, log), INSTRUCTIONS, log);
  /** The requests without an answer yet. */
  const open = new Map<RequestId, AbortController>();
  /** Aborted at the end of the input. */
  const closing = new AbortController();
  let last: Promise<void> = Promise.resolve();

  const send = (answer: Answer) => write(`${JSON.stringify(answer)}\n`);
  /** One message after the other, so that no operation sees the half of another one. */
  const enqueue = (work: () => Promise<Answer | undefined>) => {
    last = last.then(async () => {
      if (closing.signal.aborted) return;
      const answer = await work();
      if (answer) await send(answer);
      // The input gets a turn, so that a cancellation is seen before the next request starts.
      await new Promise((resolve) => setImmediate(resolve));
    });
  };
  const take = (line: Uint8Array | typeof TOO_LONG) => {
    if (line === TOO_LONG) return enqueue(async () => parseFailure(`The message is longer than ${MESSAGE_LIMIT} bytes`));
    let message: unknown;
    try {
      const text = decodeUtf8(line, "The message");
      if (!text.trim()) return;
      message = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return enqueue(async () => parseFailure(`The line is not valid JSON: ${reason}`));
    }
    const cancelled = cancelledBy(message);
    if (cancelled !== undefined) return open.get(cancelled)?.abort();
    // While a code runs, this process only waits for its next operation, so it can answer.
    if (isPing(message)) return void handle(message).then((answer) => answer && send(answer));
    const id = requestId(message);
    const controller = new AbortController();
    if (id !== undefined) open.set(id, controller);
    enqueue(async () => {
      try {
        return controller.signal.aborted ? undefined : await handle(message, AbortSignal.any([controller.signal, closing.signal]));
      } finally {
        if (id !== undefined && open.get(id) === controller) open.delete(id);
      }
    });
  };

  log(`TypedMark serves ${collection.collectionRoot} over MCP, ${collection.writes ? "with writes" : "read-only"}`);
  const lines = new LineSplitter(MESSAGE_LIMIT);
  try {
    for await (const chunk of input) for (const line of lines.push(chunk)) take(line);
    closing.abort();
    await last;
  } finally {
    closing.abort();
    sandbox.close();
  }
}
