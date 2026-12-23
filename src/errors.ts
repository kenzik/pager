// Failure classes for queue jobs. Anything else (network TypeError, Whisper error, ...) is
// treated as retryable.

/** Retrying won't help (bad request, missing permission). The job is acked, not retried. */
export class PermanentError extends Error {
  override name = "PermanentError";
}

/** Transient (5xx, 429). `retryAfterSec` is a server hint, e.g. Telegram's retry_after. */
export class RetryableError extends Error {
  override name = "RetryableError";
  constructor(
    message: string,
    readonly retryAfterSec?: number,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** The Twilio recording media is 404. Usually already delivered and deleted (a duplicate job). */
export class RecordingGoneError extends Error {
  override name = "RecordingGoneError";
}

/** HTTP status -> error class for a failed external call. */
export function httpError(message: string, status: number, retryAfterSec?: number): Error {
  if (status === 429 || status >= 500) return new RetryableError(message, retryAfterSec);
  return new PermanentError(message);
}
