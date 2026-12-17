// The stored history is the only source of bank data. When it cannot be used, the Worker
// serves none at all, rather than answers that look normal but hide a lost key, a replaced
// key or a broken database.
import { PublicError } from "../errors";

export type StoreFailure =
  /** The encryption key is not bound, or cannot be read. */
  | "key_missing"
  /** The key is not 32 bytes of base64. */
  | "key_invalid"
  /** The key is not the one the stored rows were sealed with (replaced or rotated). */
  | "key_mismatch"
  /** The database is not bound. */
  | "database_missing"
  /** D1 refused a query. */
  | "database_error"
  /** A stored row did not open with the right key: damaged or moved data. */
  | "row_unreadable";

export class StoreUnavailableError extends PublicError {
  constructor(readonly failure: StoreFailure) {
    super(
      `The stored transaction history is unavailable (${failure}). Bank data is not served until it is fixed; open /setup for details.`,
      "store_unavailable",
    );
  }
}

export function isStoreUnavailable(error: unknown): error is StoreUnavailableError {
  return error instanceof StoreUnavailableError;
}

/** May pass on its own: worth one more try, and not worth an email from a single request. */
export function isMomentaryFailure(failure: StoreFailure): boolean {
  return failure === "database_error";
}

/** Whether to try again: a momentary store failure, or an error that is not the store's own. */
export function isRetryable(error: unknown): boolean {
  return !isStoreUnavailable(error) || isMomentaryFailure(error.failure);
}

/**
 * Runs a store operation, turning any failure that is not already a store failure into `failure`.
 * The original error is logged first (describeError: type, message and cause; D1 queries bind
 * their values and a JSON.parse error's message is left out, so no stored data is logged), since
 * `failure` alone can't say what went wrong. A store failure from inside (a row that does not
 * open) was logged where it happened.
 */
export async function asStoreFailure<T>(failure: StoreFailure, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (isStoreUnavailable(error)) throw error;
    console.error(JSON.stringify({ message: "Store operation failed", failure, ...describeError(error) }));
    throw new StoreUnavailableError(failure);
  }
}

/**
 * An error for the owner-only logs: its type, message and cause, cut short. A SyntaxError's
 * message is left out: JSON.parse quotes the text it failed on, which can be an opened row.
 */
export function describeError(error: unknown): { errorType: string; errorMessage?: string; cause?: string } {
  if (!(error instanceof Error)) return { errorType: typeof error };
  if (error instanceof SyntaxError) return { errorType: error.name };
  const cause = !(error.cause instanceof Error) ? undefined
    : error.cause instanceof SyntaxError ? error.cause.name
    : `${error.cause.name}: ${error.cause.message}`.slice(0, 300);
  return { errorType: error.name, errorMessage: error.message.slice(0, 500), ...(cause === undefined ? {} : { cause }) };
}
