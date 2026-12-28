import { readCollectionModel } from "./validator";
import { SchemaRegistry } from "./schema-registry";
import { readStableCollection, SnapshotChangedError } from "./snapshot";
import { evaluateQuery, parseQuery, QueryError, QUERY_VERSION, type Descriptor, type QueryResult } from "./query-engine";
export { QueryError, QUERY_VERSION } from "./query-engine";
export type { QueryResult } from "./query-engine";

export interface QueryInput {
  collectionRoot: string;
  schemaDirectory: string;
  queryVersion: string;
  query: unknown;
}

/** The descriptor of a query, when this tool has the version of the contract that the caller names. */
export function readQuery(input: Pick<QueryInput, "query" | "queryVersion">, registry: () => SchemaRegistry): Descriptor {
  if (
    typeof input.queryVersion !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\s\S])/u.test(
      input.queryVersion,
    )
  )
    throw new QueryError("QRY-2", "An explicit exact query-contract version is required");
  if (input.queryVersion !== QUERY_VERSION)
    throw new QueryError("EXT-19", `Query-contract version ${input.queryVersion} is not supported`, { extension: "typedmark:queries" });
  return parseQuery(input.query, registry());
}

export function queryCollection(input: QueryInput): QueryResult {
  const query = readQuery(input, () => new SchemaRegistry(input.schemaDirectory));
  try {
    const model = readStableCollection(input.collectionRoot, (snapshotRoot, info) =>
      readCollectionModel({ ...input, collectionRoot: snapshotRoot }, { blockedPaths: info.blockedPaths }),
    );
    return evaluateQuery(model, query);
  } catch (error) {
    if (error instanceof SnapshotChangedError) throw new QueryError("CM-305", error.message);
    throw error;
  }
}
