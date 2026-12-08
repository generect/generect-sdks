/** Error hierarchy mirroring the API envelope {status, status_code, detail}.
 *  See https://docs.generect.com/api-reference/errors */

export class GenerectError extends Error {}

export class APIError extends GenerectError {
  constructor(
    public statusCode: number,
    public detail: unknown = null,
    public body: Record<string, unknown> = {},
  ) {
    super(`HTTP ${statusCode}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
    this.name = new.target.name;
  }
}

export class BadRequestError extends APIError {}       // 400
export class AuthenticationError extends APIError {}   // 401 — remember the `Token ` prefix
export class InsufficientBalanceError extends APIError {} // 402
export class ForbiddenError extends APIError {}        // 403
export class NotFoundError extends APIError {}         // 404
export class RateLimitError extends APIError {}        // 429 — retried automatically first
/** 5xx. Retried first when a retry cannot charge twice: 503 for every request,
 *  any 5xx for a GET. A POST that got 500, 502 or 504 is not sent again: the API
 *  may have started (and may still finish and charge) the work. */
export class ServerError extends APIError {}

export class JobFailedError extends GenerectError {
  constructor(public jobId: string, public body: Record<string, unknown> = {}) {
    super(`Bulk job ${jobId} finished with status 'error'`);
    this.name = "JobFailedError";
  }
}
export class JobTimeoutError extends GenerectError {}

/** The client gave up waiting; the API did not necessarily stop working.
 *
 * Raised instead of retrying, because a retry after a timeout is how one
 * answer gets paid for twice: the API keeps a request for up to 20 minutes,
 * and a billable operation that completes server-side is billed whether or not
 * anyone was still listening.
 */
export class RequestTimeoutError extends GenerectError {
  constructor(public timeoutMs: number) {
    super(
      `The request exceeded the client timeout of ${Math.round(timeoutMs / 1000)}s. ` +
        `The API may still finish it, and a billable operation is charged when it completes — ` +
        `check your usage before sending it again, or raise \`timeoutMs\`.`,
    );
    this.name = "RequestTimeoutError";
  }
}

/** The connection broke after a billable request may have reached the API.
 *
 * Raised instead of retrying: the API may be finishing the request, and a
 * billable operation is charged when it completes, so sending it again could
 * buy the same answer twice. `original` is the network error.
 */
export class ResponseLostError extends GenerectError {
  constructor(public original?: unknown) {
    super(
      "The connection broke after the request was sent, so it is unknown whether the API is " +
        "finishing it. A billable operation is charged when it completes — check your usage " +
        "before sending it again.",
    );
    this.name = "ResponseLostError";
  }
}

const INSUFFICIENT_FUNDS_MARKER = "insufficient funds";

export function errorFor(status: number, detail: unknown, body: Record<string, unknown>): APIError {
  // Compat shim: older backends surface an empty wallet as 400 with the
  // "Insufficient funds in the account." detail (fixed to 402 server-side).
  if (status === 400 && typeof detail === "string" && detail.toLowerCase().includes(INSUFFICIENT_FUNDS_MARKER)) {
    return new InsufficientBalanceError(status, detail, body);
  }
  const map: Record<number, new (s: number, d: unknown, b: Record<string, unknown>) => APIError> = {
    400: BadRequestError, 401: AuthenticationError, 402: InsufficientBalanceError,
    403: ForbiddenError, 404: NotFoundError, 429: RateLimitError,
  };
  const Cls = map[status] ?? (status >= 500 ? ServerError : APIError);
  return new Cls(status, detail, body);
}
