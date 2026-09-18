"""Core behavior: auth header, retries, error mapping, envelope accessors, job polling."""

import httpx
import pytest

from generect import (
    Generect,
    InsufficientBalanceError,
    JobFailedError,
    RateLimitError,
)


def make_client(handler, **kw):
    kw.setdefault("backoff_base", 0.0)  # no real sleeping in tests
    return Generect(api_key="test-key", transport=httpx.MockTransport(handler), **kw)


def test_sends_token_auth_and_correct_url():
    seen = {}

    def handler(request):
        seen["auth"] = request.headers["Authorization"]
        seen["url"] = str(request.url)
        seen["json"] = request.read()
        return httpx.Response(200, json={"data": [], "meta": {"amount_charged": 0.0}})

    g = make_client(handler)
    g.search.database_leads(job_titles=["cto"], locations=None, per_page=5)
    assert seen["auth"] == "Token test-key"
    assert seen["url"] == "https://api.generect.com/api/v1/search/database/leads/"
    assert b"locations" not in seen["json"]  # None fields dropped
    assert b"job_titles" in seen["json"]


def test_retries_429_then_succeeds():
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, json={"status": "error", "status_code": 429,
                                             "detail": "Too Many Requests"})
        return httpx.Response(200, json={"data": [{"id": "x"}], "meta": {"amount_charged": 0.0067}})

    g = make_client(handler)
    resp = g.search.database_leads(job_titles=["cto"])
    assert calls["n"] == 2
    assert resp.data == [{"id": "x"}]
    assert resp.amount_charged == 0.0067


def test_429_raises_after_retries_exhausted():
    def handler(request):
        return httpx.Response(429, json={"status": "error", "status_code": 429,
                                         "detail": "Too Many Requests"})

    g = make_client(handler, max_retries=1)
    with pytest.raises(RateLimitError) as e:
        g.enrich.realtime_lead(linkedin_url="https://linkedin.com/in/x")
    assert e.value.status_code == 429


def test_402_maps_to_insufficient_balance_and_no_retry():
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        return httpx.Response(402, json={"status": "error", "status_code": 402,
                                         "detail": "Insufficient funds in the account."})

    g = make_client(handler)
    with pytest.raises(InsufficientBalanceError) as e:
        g.email.find(lead_id="abc")
    assert calls["n"] == 1  # 4xx (non-429) must not retry
    assert "Insufficient funds" in str(e.value.detail)


def test_wait_bulk_polls_until_completed():
    states = iter([
        {"data": None, "meta": {"status": "pending"}},
        {"data": None, "meta": {"status": "processing"}},
        {"data": [{"valid_email": "a@b.co"}], "meta": {"status": "completed", "amount_charged": 0.02}},
    ])

    def handler(request):
        assert str(request.url).endswith("/email/find/bulk/j1/")
        return httpx.Response(200, json=next(states))

    g = make_client(handler)
    resp = g.email.wait_find_bulk("j1", wait_timeout=5, poll_interval=0.0)
    assert resp.status == "completed"
    assert resp.data[0]["valid_email"] == "a@b.co"


def test_wait_bulk_raises_on_error_status():
    def handler(request):
        return httpx.Response(200, json={"data": None, "meta": {"status": "error"}})

    g = make_client(handler)
    with pytest.raises(JobFailedError):
        g.enrich.wait_leads_bulk("j2", wait_timeout=5, poll_interval=0.0)


def test_400_insufficient_funds_maps_to_insufficient_balance():
    """Compat shim: pre-402-fix backends send 400 with the funds detail."""

    def handler(request):
        return httpx.Response(400, json={"status": "error", "status_code": 400,
                                         "detail": "Insufficient funds in the account."})

    g = make_client(handler)
    with pytest.raises(InsufficientBalanceError):
        g.email.find(lead_id="abc")


# ── Timeouts (2026-09-19) ────────────────────────────────────────────────
#
# The old default gave up after 300s while the API keeps a request for up to
# 1200s, and every transport failure — including that timeout — was retried.
# Both halves cost money: /preview/leads/ has run p95 576s, so the client
# abandoned calls the API went on to finish and bill, then sent them again.


def test_waits_as_long_as_the_api_is_willing_to_work():
    from generect import DEFAULT_TIMEOUT

    assert DEFAULT_TIMEOUT == 1200.0


def test_a_billable_request_is_not_sent_again_after_giving_up_on_it():
    from generect import RequestTimeoutError

    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        raise httpx.ReadTimeout("timed out", request=request)

    g = make_client(handler)
    with pytest.raises(RequestTimeoutError) as excinfo:
        g.search.realtime_leads(job_titles=["cto"])

    assert calls["n"] == 1
    assert "charged when it completes" in str(excinfo.value)


def test_a_connection_that_never_reached_the_api_is_retried():
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        if calls["n"] == 1:
            raise httpx.ConnectError("refused", request=request)
        return httpx.Response(200, json={"data": [{"id": "x"}]})

    g = make_client(handler)
    resp = g.search.database_leads(job_titles=["cto"])
    assert calls["n"] == 2
    assert resp.get("data")


def test_tells_the_api_which_client_it_is():
    from generect import __version__

    seen = {}

    def handler(request):
        seen["client"] = request.headers.get("X-Generect-Client")
        seen["ua"] = request.headers.get("User-Agent")
        return httpx.Response(200, json={"data": []})

    g = make_client(handler)
    g.search.database_leads(job_titles=["cto"])
    assert seen["client"] == f"generect-python/{__version__}"
    assert seen["ua"] == seen["client"]


def test_version_matches_pyproject_so_the_user_agent_cannot_go_stale():
    import tomllib
    from pathlib import Path

    from generect import __version__

    pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
    declared = tomllib.loads(pyproject.read_text())["project"]["version"]
    assert __version__ == declared
