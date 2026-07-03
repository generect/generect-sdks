# Generect SDKs

Official client libraries for the [Generect Live API](https://docs.generect.com).

| Language | Package | Directory |
| --- | --- | --- |
| Python ≥3.9 | `generect` (PyPI) | [`python/`](python/) |
| TypeScript / Node ≥18 | `@generect/sdk` (npm) | [`typescript/`](typescript/) |

Both are a thin, handwritten core around the pinned [OpenAPI spec](openapi/openapi.yaml):
Token auth, automatic retries with exponential backoff on `429`/`5xx`, bulk-job
polling helpers, and the real USD cost of every call surfaced from `meta.amount_charged`.

See each directory's README for a quickstart. Docs: https://docs.generect.com
