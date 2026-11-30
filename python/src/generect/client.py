"""Thin, dependency-light client for the Generect Live API.

Design notes
------------
- Every method mirrors one documented endpoint 1:1 (paths pinned to the
  OpenAPI spec in ``openapi/openapi.yaml``); filters are passed as keyword
  arguments and sent verbatim, so new API fields work without an SDK update.
- Responses come back as :class:`ApiResponse` — a ``dict`` of the raw body
  with ``.data``, ``.meta`` and ``.amount_charged`` conveniences.
- ``429`` and ``5xx`` are retried with exponential backoff + jitter;
  other ``4xx`` raise immediately (the request itself must change).
- Bulk endpoints return a job; ``wait()`` helpers poll until
  ``completed`` / ``error`` (see docs: data stays null until completed).
"""

from __future__ import annotations

import os
import random
import time
from typing import Any, Optional

import httpx

from ._version import __version__
from .errors import JobFailedError, JobTimeoutError, RequestTimeoutError, ResponseLostError, error_for

DEFAULT_BASE_URL = "https://api.generect.com/api/v1"

#: Whole-request timeout, seconds.
#:
#: Matched to how long the API itself will keep a request (its workers time out
#: at 1200s). Giving up earlier does not save money, it spends it: a billable
#: operation that finishes server-side is charged whether or not the caller is
#: still listening, and ``/preview/leads/`` alone has run p95 576s with a
#: measured worst case of 819s. The old 300s default abandoned those calls and
#: paid for them anyway.
DEFAULT_TIMEOUT = 1200.0

#: What we call ourselves to the API — see ``X-Generect-Client``.
_CLIENT_ID = f"generect-python/{__version__}"

#: Methods that never start billable work, so sending one again costs nothing.
_SAFE_TO_RESEND = frozenset({"GET", "HEAD", "OPTIONS"})
#: Answers that mean the API did not do the work: rate limited, or unavailable.
#: Every method may be retried on these.
_RETRY_ANY_METHOD = frozenset({429, 503})
_TERMINAL_OK = "completed"
_TERMINAL_FAIL = ("error", "failed")


class ApiResponse(dict):
    """Raw response body with typed accessors for the ``data``/``meta`` envelope."""

    @property
    def data(self) -> Any:
        return self.get("data")

    @property
    def meta(self) -> dict:
        return self.get("meta") or {}

    @property
    def amount_charged(self) -> Optional[float]:
        """Real USD cost of this call, as billed (``meta.amount_charged``)."""
        return self.meta.get("amount_charged")

    @property
    def job_id(self) -> Optional[str]:
        return self.meta.get("job_id") or self.get("job_id")

    @property
    def status(self) -> Optional[str]:
        return self.meta.get("status") or self.get("status")


class Generect:
    """Synchronous Generect API client.

    >>> g = Generect(api_key="...")          # or env GENERECT_API_KEY
    >>> g.search.database_leads(job_titles=["cto"], locations=["Germany"], per_page=5)
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = 3,
        backoff_base: float = 1.0,
        backoff_cap: float = 30.0,
        transport: Optional[httpx.BaseTransport] = None,
    ):
        api_key = api_key or os.environ.get("GENERECT_API_KEY")
        if not api_key:
            raise ValueError("api_key is required (or set GENERECT_API_KEY)")
        self._timeout = timeout
        self._max_retries = max_retries
        self._backoff_base = backoff_base
        self._backoff_cap = backoff_cap
        self._http = httpx.Client(
            base_url=base_url.rstrip("/"),
            timeout=httpx.Timeout(timeout, connect=10.0),
            headers={
                "Authorization": f"Token {api_key}",
                "User-Agent": _CLIENT_ID,
                # Which of Generect's own clients this is, so a charge in the
                # ledger can be attributed to the SDK rather than to raw API
                # traffic.
                "X-Generect-Client": _CLIENT_ID,
            },
            transport=transport,
        )
        self.search = _Search(self)
        self.enrich = _Enrich(self)
        self.email = _Email(self)
        self.phone = _Phone(self)
        self.preview = _Preview(self)
        self.accounts = _Accounts(self)
        self.webhooks = _Webhooks(self)

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "Generect":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # -- core ---------------------------------------------------------------

    def request(self, method: str, path: str, json: Optional[dict] = None,
                params: Optional[dict] = None) -> ApiResponse:
        """Escape hatch: call any endpoint. ``path`` must end with ``/``."""
        if json is not None:
            json = {k: v for k, v in json.items() if v is not None}
        # A POST starts billable work the moment it reaches the API, and the
        # API charges it when it completes, whoever is still listening. So it is
        # sent again only when it provably did not reach the API (or the API
        # said it did no work); a GET can always be sent again.
        resend_safe = method.upper() in _SAFE_TO_RESEND
        attempt = 0
        while True:
            try:
                resp = self._http.request(method, path, json=json, params=params)
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                # Never reached the API (no connection, or none free in the
                # pool): nothing was done and nothing was charged, so trying
                # again is free.
                if attempt >= self._max_retries:
                    raise
                self._sleep(attempt, None)
                attempt += 1
                continue
            except httpx.TimeoutException as exc:
                # We stopped listening, but the request was sent and the API may
                # be finishing it now. Retrying would buy the same answer twice.
                raise RequestTimeoutError(self._timeout) from exc
            except httpx.TransportError as exc:
                # The connection broke after the request may have gone out
                # (reset, server closed it, a proxy gave up). For a POST nobody
                # can tell whether the API is doing the work, so it is not sent
                # a second time.
                if not resend_safe:
                    raise ResponseLostError() from exc
                if attempt >= self._max_retries:
                    raise
                self._sleep(attempt, None)
                attempt += 1
                continue
            if resp.status_code < 400:
                try:
                    body = resp.json()
                except ValueError:
                    body = {}
                return ApiResponse(body if isinstance(body, dict) else {"data": body})
            # 500/502/504 on a POST can come after the work started (a gateway
            # timing out on a long request is a 504 while the API keeps going),
            # so only 429 and 503 are retried for every method.
            retryable = resp.status_code in _RETRY_ANY_METHOD or (
                resend_safe and resp.status_code >= 500)
            if retryable and attempt < self._max_retries:
                self._sleep(attempt, resp.headers.get("Retry-After"))
                attempt += 1
                continue
            try:
                body = resp.json()
            except ValueError:
                body = {}
            detail = body.get("detail") if isinstance(body, dict) else None
            raise error_for(resp.status_code, detail, body if isinstance(body, dict) else None)

    def _sleep(self, attempt: int, retry_after: Optional[str]) -> None:
        if retry_after:
            try:
                time.sleep(min(float(retry_after), self._backoff_cap))
                return
            except ValueError:
                pass
        delay = min(self._backoff_base * (2 ** attempt), self._backoff_cap)
        time.sleep(delay + random.uniform(0, delay / 4))

    def _wait_job(self, poll_path: str, job_id: str, *, wait_timeout: float,
                  poll_interval: float) -> ApiResponse:
        deadline = time.monotonic() + wait_timeout
        interval = poll_interval
        while True:
            body = self.request("GET", poll_path)
            status = body.status
            if status == _TERMINAL_OK:
                return body
            if status in _TERMINAL_FAIL:
                raise JobFailedError(job_id, body)
            if time.monotonic() >= deadline:
                raise JobTimeoutError(f"job {job_id} still '{status}' after {wait_timeout}s")
            time.sleep(interval)
            interval = min(interval * 1.5, 10.0)


class _Namespace:
    def __init__(self, client: Generect):
        self._c = client


class _Search(_Namespace):
    """POST /search/{database|realtime}/... — database counts are free,
    realtime counts are billed (see docs: Database vs Real-time)."""

    def database_leads(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/database/leads/", json=filters)

    def database_leads_count(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/database/leads/count/", json=filters)

    def realtime_leads(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/realtime/leads/", json=filters)

    def realtime_leads_count(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/realtime/leads/count/", json=filters)

    def database_companies(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/database/companies/", json=filters)

    def database_companies_count(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/database/companies/count/", json=filters)

    def realtime_companies(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/realtime/companies/", json=filters)

    def realtime_companies_count(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/realtime/companies/count/", json=filters)

    def database_company_leads(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/database/company-leads/", json=filters)

    def database_company_leads_count(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/database/company-leads/count/", json=filters)

    def realtime_company_leads(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/search/realtime/company-leads/", json=filters)


class _Enrich(_Namespace):
    """POST /enrich/... — No Data No Charge: a not-found enrich is free."""

    def database_lead(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/database/lead/", json=kwargs)

    def realtime_lead(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/realtime/lead/", json=kwargs)

    def database_company(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/database/company/", json=kwargs)

    def realtime_company(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/realtime/company/", json=kwargs)

    # bulk (max 50 items per request)
    def database_leads_bulk(self, items: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/database/leads/bulk/", json={"items": items, **kwargs})

    def realtime_leads_bulk(self, items: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/realtime/leads/bulk/", json={"items": items, **kwargs})

    def database_companies_bulk(self, items: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/database/companies/bulk/", json={"items": items, **kwargs})

    def realtime_companies_bulk(self, items: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/enrich/realtime/companies/bulk/", json={"items": items, **kwargs})

    def leads_bulk_status(self, job_id: str) -> ApiResponse:
        return self._c.request("GET", f"/enrich/leads/bulk/{job_id}/")

    def companies_bulk_status(self, job_id: str) -> ApiResponse:
        return self._c.request("GET", f"/enrich/companies/bulk/{job_id}/")

    def wait_leads_bulk(self, job_id: str, *, wait_timeout: float = 600.0,
                        poll_interval: float = 2.0) -> ApiResponse:
        return self._c._wait_job(f"/enrich/leads/bulk/{job_id}/", job_id,
                                 wait_timeout=wait_timeout, poll_interval=poll_interval)

    def wait_companies_bulk(self, job_id: str, *, wait_timeout: float = 600.0,
                            poll_interval: float = 2.0) -> ApiResponse:
        return self._c._wait_job(f"/enrich/companies/bulk/{job_id}/", job_id,
                                 wait_timeout=wait_timeout, poll_interval=poll_interval)


class _Email(_Namespace):
    """Email Finder bills only valid found emails; validation bills per email."""

    def find(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/email/find/", json=kwargs)

    def find_bulk(self, leads: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/email/find/bulk/", json={"leads": leads, **kwargs})

    def find_bulk_status(self, job_id: str) -> ApiResponse:
        return self._c.request("GET", f"/email/find/bulk/{job_id}/")

    def wait_find_bulk(self, job_id: str, *, wait_timeout: float = 600.0,
                       poll_interval: float = 2.0) -> ApiResponse:
        return self._c._wait_job(f"/email/find/bulk/{job_id}/", job_id,
                                 wait_timeout=wait_timeout, poll_interval=poll_interval)

    def validate(self, emails: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/email/validate/", json={"emails": emails, **kwargs})


class _Phone(_Namespace):
    """Phone Finder — billed per found phone only."""

    def find(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/phone/find/", json=kwargs)

    def find_bulk(self, leads: list, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/phone/find/bulk/", json={"leads": leads, **kwargs})

    def find_bulk_status(self, job_id: str) -> ApiResponse:
        return self._c.request("GET", f"/phone/find/bulk/{job_id}/")

    def wait_find_bulk(self, job_id: str, *, wait_timeout: float = 600.0,
                       poll_interval: float = 2.0) -> ApiResponse:
        return self._c._wait_job(f"/phone/find/bulk/{job_id}/", job_id,
                                 wait_timeout=wait_timeout, poll_interval=poll_interval)


class _Preview(_Namespace):
    def leads(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/preview/leads/", json=filters)

    def leads_count(self, **filters) -> ApiResponse:
        return self._c.request("POST", "/preview/leads/count/", json=filters)


class _Accounts(_Namespace):
    def me(self) -> ApiResponse:
        return self._c.request("GET", "/accounts/me/")

    def usage(self, **params) -> ApiResponse:
        return self._c.request("GET", "/accounts/usage/", params=params or None)

    def transactions(self, **params) -> ApiResponse:
        return self._c.request("GET", "/accounts/transactions/", params=params or None)


class _Webhooks(_Namespace):
    def list(self) -> ApiResponse:
        return self._c.request("GET", "/webhooks/")

    def create(self, **kwargs) -> ApiResponse:
        return self._c.request("POST", "/webhooks/", json=kwargs)

    def get(self, webhook_id: str) -> ApiResponse:
        return self._c.request("GET", f"/webhooks/{webhook_id}/")

    def update(self, webhook_id: str, **kwargs) -> ApiResponse:
        return self._c.request("PATCH", f"/webhooks/{webhook_id}/", json=kwargs)

    def delete(self, webhook_id: str) -> ApiResponse:
        return self._c.request("DELETE", f"/webhooks/{webhook_id}/")

    def test(self, webhook_id: str) -> ApiResponse:
        return self._c.request("POST", f"/webhooks/{webhook_id}/test/")
