# Generect SDKs

Official client libraries for the [Generect Live API](https://docs.generect.com): search and enrich companies, find a work email from a first name, a last name and a company domain, and verify emails.

| Language | Package | Directory |
| --- | --- | --- |
| Python ≥3.9 | `generect` (PyPI) | [`python/`](python/) |
| TypeScript / Node ≥18 | `@generect/sdk` (npm) | [`typescript/`](typescript/) |

Both are a thin, handwritten core around the pinned [OpenAPI spec](openapi/openapi.yaml):
Token auth, retries with exponential backoff only where a retry cannot charge twice,
bulk-job polling helpers, and the real USD cost of every call surfaced from `meta.amount_charged`.

**Billable requests are never paid for twice by the client.** The default timeout is 1200 s,
the API's own limit. A request is retried when it never reached the API (DNS, refused or
timed-out connection), and on `429` and `503` (the API did no work). A `GET` is also retried
after any `5xx` or a broken connection. A billable `POST` that timed out, lost its connection
after sending, or got `500`/`502`/`504` is **not** sent again: the API may still finish it and
charge it. The client raises `RequestTimeoutError`, `ResponseLostError` or `ServerError`;
check your usage before sending it again.

See each directory's README for a quickstart. Docs: https://docs.generect.com
