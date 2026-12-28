import packageJson from "../../package.json";
import { isMapping } from "../field-values";

/*
 * The Model Context Protocol over JSON-RPC 2.0, for a server that has only tools. A message goes in,
 * and its answer comes out. Two eras of the protocol are served:
 * - Since 2026-07-28, each request names its version, and there is no session:
 *   https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 * - Before, `initialize` fixes one version for the process:
 *   https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
 */

type Data = Record<string, unknown>;

/**
 * The versions of this server, the latest first. 2025-03-26 is left out, because only that one
 * demands batches. Its clients are offered another version.
 */
const STATELESS = ["2026-07-28"];
const WITH_SESSION = ["2025-11-25", "2025-06-18", "2024-11-05"];
export const PROTOCOL_VERSIONS = [...STATELESS, ...WITH_SESSION];
const META = "io.modelcontextprotocol";
const SERVER = { name: "typedmark", title: "TypedMark", version: packageJson.version };

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_VERSION = -32022;

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: unknown;
  isError?: true;
}
export interface Tool {
  definition: { name: string; title: string; description: string; inputSchema: Data; annotations: Data };
  /** Wrong arguments are a result with `isError`, which a model can correct. Undefined for a call that `signal` stopped. */
  call(args: Data, signal: AbortSignal): Promise<ToolResult | undefined>;
}
/** An error of the server itself, with data for the client. Its stack is in the log. */
export class ToolDefect extends Error {
  constructor(
    message: string,
    readonly data: Data,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export type RequestId = string | number;
export interface Answer {
  jsonrpc: "2.0";
  /** Absent when the id of the request could not be read. The protocol has no null here. */
  id?: RequestId;
  result?: Data;
  error?: { code: number; message: string; data?: unknown };
}
class ProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const failure = (id: RequestId | undefined, code: number, message: string, data?: unknown): Answer => ({
  jsonrpc: "2.0",
  ...(id === undefined ? {} : { id }),
  error: { code, message, ...(data === undefined ? {} : { data }) },
});
export const parseFailure = (message: string): Answer => failure(undefined, PARSE_ERROR, message);

const isId = (value: unknown): value is RequestId => typeof value === "string" || Number.isSafeInteger(value);
/** The request that a client does not wait for any more. */
export const cancelledBy = (message: unknown): RequestId | undefined => {
  if (!isMapping(message) || message.method !== "notifications/cancelled" || Object.hasOwn(message, "id") || !isMapping(message.params)) return undefined;
  return isId(message.params.requestId) ? message.params.requestId : undefined;
};
/** The id of a message that waits for an answer. */
export const requestId = (message: unknown): RequestId | undefined =>
  isMapping(message) && typeof message.method === "string" && isId(message.id) ? message.id : undefined;

/** Whether a client asks for a sign of life. The answer depends on nothing, so it does not have to wait for another request. */
export const isPing = (message: unknown): boolean => isMapping(message) && message.method === "ping";

const metaOf = ({ _meta: meta }: Data): Data => (isMapping(meta) ? meta : {});
const versionOf = (params: Data): unknown => metaOf(params)[`${META}/protocolVersion`];

/** The handler of one connection. `log` gets the stack of each defect. */
export function protocolHandler(tools: readonly Tool[], instructions: string, log: (text: string) => void) {
  /** The version that `initialize` fixed. */
  let session: string | undefined;
  const capabilities = { tools: {} };

  /** Whether the request belongs to the era without a session. */
  function isStateless(method: string, params: Data): boolean {
    const version = versionOf(params);
    if (version === undefined) {
      if (session !== undefined && method !== "server/discover") return false;
      throw new ProtocolError(INVALID_PARAMS, `The request has no ${META}/protocolVersion in _meta, and no initialize came before it`);
    }
    if (typeof version !== "string") throw new ProtocolError(INVALID_PARAMS, `${META}/protocolVersion must be a string`);
    if (!PROTOCOL_VERSIONS.includes(version))
      throw new ProtocolError(UNSUPPORTED_VERSION, "Unsupported protocol version", { supported: PROTOCOL_VERSIONS, requested: version });
    if (!STATELESS.includes(version)) return false;
    if (!isMapping(metaOf(params)[`${META}/clientCapabilities`])) throw new ProtocolError(INVALID_PARAMS, `_meta must have ${META}/clientCapabilities`);
    return true;
  }

  async function run(method: string, params: Data, signal: AbortSignal): Promise<Data | undefined> {
    if (method === "initialize") {
      const { protocolVersion } = params;
      if (typeof protocolVersion !== "string") throw new ProtocolError(INVALID_PARAMS, "initialize needs a protocolVersion");
      session = WITH_SESSION.includes(protocolVersion) ? protocolVersion : WITH_SESSION[0]!;
      return { protocolVersion: session, capabilities, serverInfo: SERVER, instructions };
    }
    const cursorless = () => {
      if (params.cursor !== undefined) throw new ProtocolError(INVALID_PARAMS, "The list has one page, so there is no such cursor");
    };
    const methods: Record<string, (() => Data | Promise<ToolResult | undefined>) | undefined> = {
      "server/discover": () => ({ supportedVersions: PROTOCOL_VERSIONS, capabilities, instructions }),
      "tools/list": () => (cursorless(), { tools: tools.map(({ definition }) => definition) }),
      "tools/call": () => callTool(params, signal),
    };
    // The era without a session has no ping. A client of the other one can send it before `initialize`.
    if (method === "ping" && versionOf(params) === undefined) return {};
    const answer = Object.hasOwn(methods, method) ? methods[method] : undefined;
    // The version counts first: the methods of a version that this server does not have can be other ones.
    const stateless = (answer || versionOf(params) !== undefined) && isStateless(method, params);
    if (!answer) throw new ProtocolError(METHOD_NOT_FOUND, `Method not found: ${method}`);
    const result = await answer();
    if (!result || !stateless) return result && { ...result };
    // The list depends on how the server was started, so nobody keeps it.
    const cache = method === "tools/call" ? {} : { ttlMs: 0, cacheScope: "private" };
    return { resultType: "complete", ...result, ...cache, _meta: { [`${META}/serverInfo`]: SERVER } };
  }

  async function callTool({ name, arguments: args = {} }: Data, signal: AbortSignal): Promise<ToolResult | undefined> {
    const tool = tools.find(({ definition }) => definition.name === name);
    if (!tool) throw new ProtocolError(INVALID_PARAMS, `Unknown tool: ${typeof name === "string" ? name : JSON.stringify(name)}`);
    if (!isMapping(args)) throw new ProtocolError(INVALID_PARAMS, `The arguments of ${tool.definition.name} must be an object`);
    return tool.call(args, signal);
  }

  /** The answer to one message; undefined for a notification, and for a request that was cancelled. */
  return async function handle(message: unknown, signal: AbortSignal = new AbortController().signal): Promise<Answer | undefined> {
    if (Array.isArray(message)) return failure(undefined, INVALID_REQUEST, "This server takes no batch. Send one message on each line");
    if (!isMapping(message)) return failure(undefined, INVALID_REQUEST, "A message must be a JSON object");
    const id = isId(message.id) ? message.id : undefined;
    const { method, params = {} } = message;
    // This server sends no request, so nothing waits for a response.
    if (method === undefined && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) return undefined;
    if (message.jsonrpc !== "2.0") return failure(id, INVALID_REQUEST, 'A message must have "jsonrpc": "2.0"');
    if (typeof method !== "string") return failure(id, INVALID_REQUEST, "A message must have a method");
    if (!Object.hasOwn(message, "id")) return undefined;
    if (id === undefined) return failure(undefined, INVALID_REQUEST, "The id of a request must be a string or an integer");
    try {
      if (!isMapping(params)) throw new ProtocolError(INVALID_PARAMS, "params must be an object");
      const result = await run(method, params, signal);
      return result && !signal.aborted ? { jsonrpc: "2.0", id, result } : undefined;
    } catch (error) {
      if (error instanceof ProtocolError) return failure(id, error.code, error.message, error.data);
      log(error instanceof Error ? `${error.stack ?? error.message}${error.cause instanceof Error ? `\nCaused by: ${error.cause.stack}` : ""}` : String(error));
      return failure(id, INTERNAL_ERROR, error instanceof Error ? error.message : String(error), error instanceof ToolDefect ? error.data : undefined);
    }
  };
}
