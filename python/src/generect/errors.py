"""Exception hierarchy mirroring the Generect API error envelope.

Every API error is `{"status": "error", "status_code": <int>, "detail": <str|dict>}`
(see https://docs.generect.com/api-reference/errors). The client raises the most
specific subclass for the HTTP status and keeps the parsed body on the exception.
"""

from __future__ import annotations

from typing import Any, Optional


class GenerectError(Exception):
    """Base class for all SDK errors."""


class APIError(GenerectError):
    """An HTTP error response from the API."""

    def __init__(self, status_code: int, detail: Any = None, body: Optional[dict] = None):
        self.status_code = status_code
        self.detail = detail
        self.body = body or {}
        super().__init__(f"HTTP {status_code}: {detail}")


class BadRequestError(APIError):
    """400 — invalid parameters, or a lookup that matched no record."""


class AuthenticationError(APIError):
    """401 — missing or invalid API token (remember the `Token ` prefix)."""


class InsufficientBalanceError(APIError):
    """402 — balance too low; top up or enable auto top-up."""


class ForbiddenError(APIError):
    """403 — the account or key is not entitled to this endpoint."""


class NotFoundError(APIError):
    """404 — resource does not exist (e.g. lead not found by email, expired job)."""


class RateLimitError(APIError):
    """429 — parallel-request or capacity limit hit; the client retries these
    automatically with exponential backoff before raising."""


class ServerError(APIError):
    """5xx — transient server failure; retried automatically before raising."""


class JobFailedError(GenerectError):
    """A bulk job finished with status ``error``."""

    def __init__(self, job_id: str, body: Optional[dict] = None):
        self.job_id = job_id
        self.body = body or {}
        super().__init__(f"Bulk job {job_id} finished with status 'error'")


class JobTimeoutError(GenerectError):
    """A bulk job did not finish within ``wait_timeout`` seconds."""


class RequestTimeoutError(GenerectError):
    """The client stopped waiting; the API did not necessarily stop working.

    Raised instead of retrying. The API keeps a request for up to 20 minutes and
    charges a billable operation when it completes, whether or not the caller is
    still listening — so sending it again after a timeout buys the same answer a
    second time.
    """

    def __init__(self, timeout: float):
        self.timeout = timeout
        super().__init__(
            f"The request exceeded the client timeout of {timeout:g}s. The API may still "
            "finish it, and a billable operation is charged when it completes — check your "
            "usage before sending it again, or raise `timeout`."
        )


ERROR_BY_STATUS = {
    400: BadRequestError,
    401: AuthenticationError,
    402: InsufficientBalanceError,
    403: ForbiddenError,
    404: NotFoundError,
    429: RateLimitError,
}


_INSUFFICIENT_FUNDS_MARKER = "insufficient funds"


def error_for(status_code: int, detail: Any, body: Optional[dict]) -> APIError:
    # Compat shim: older backends surface an empty wallet as 400 with the
    # "Insufficient funds in the account." detail (fixed to 402 server-side).
    # Map both to InsufficientBalanceError so callers can rely on one type.
    if status_code == 400 and isinstance(detail, str) and _INSUFFICIENT_FUNDS_MARKER in detail.lower():
        return InsufficientBalanceError(status_code, detail, body)
    cls = ERROR_BY_STATUS.get(status_code, ServerError if status_code >= 500 else APIError)
    return cls(status_code, detail, body)
