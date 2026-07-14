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
export class ServerError extends APIError {}           // 5xx — retried automatically first

export class JobFailedError extends GenerectError {
  constructor(public jobId: string, public body: Record<string, unknown> = {}) {
    super(`Bulk job ${jobId} finished with status 'error'`);
    this.name = "JobFailedError";
  }
}
export class JobTimeoutError extends GenerectError {}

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
