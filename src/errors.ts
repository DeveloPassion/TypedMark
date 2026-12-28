/**
 * A reason to stop that lies in the input: a missing folder, a wrong value, a rule that is
 * broken. The caller can do something about it, so it is an answer. Every other error is a
 * defect of this tool, and must stay visible as one.
 */
export class InputError extends Error {
  constructor(
    message: string,
    readonly details: { rule_id?: string; paths?: string[] } = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A file of the input is not JSON. It stays a SyntaxError, but one of the input: a wrong pattern in this tool is another one. */
export class JsonError extends SyntaxError {}

export interface ErrorReason {
  rule_id?: string;
  message: string;
  /** The notes that the input can mean, when it means several, or the one that cannot be read. */
  paths?: string[];
}

/** The message of a reason in the input, for a caller that gives it a form of its own. A defect of this tool goes on. */
export function messageOf(error: unknown): string {
  const reason = reasonOf(error);
  if (!reason) throw error;
  return reason.message;
}

/** The reason in an error, as data for a caller; undefined for a defect of this tool. */
export function reasonOf(error: unknown): ErrorReason | undefined {
  if (!(error instanceof Error)) return undefined;
  const { message } = error;
  if (error instanceof InputError) {
    const { rule_id, paths } = error.details;
    return { ...(rule_id ? { rule_id } : {}), message, ...(paths ? { paths } : {}) };
  }
  // The system refuses a file or a folder when there is a system call.
  return error instanceof JsonError || "syscall" in error ? { message } : undefined;
}
