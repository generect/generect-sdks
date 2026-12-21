# generect (Python SDK)

Search and enrich companies, find a work email from a first name, a last name and a company domain, and verify emails with the [Generect API](https://docs.generect.com).

```bash
pip install generect
```

```python
from generect import Generect

g = Generect(api_key="YOUR_API_TOKEN")  # or env GENERECT_API_KEY

# Company search. Database counts are free; rows are billed per row.
filters = {"industries": ["Software Development"], "headcounts": ["51-200"], "locations": ["Germany"]}
count = g.search.database_companies_count(**filters)
companies = g.search.database_companies(**filters, limit_by=10)
print(len(companies.data), "companies for", companies.amount_charged, "USD")

# Company enrichment by domain. A company that is not found is free.
company = g.enrich.database_company(domain="microsoft.com")

# Work email from a first name, a last name and a company domain. Billed only if a valid email is found.
email = g.email.find(first_name="Jordan", last_name="Ellis", domain="microsoft.com")
print(email.data["valid_email"])

# Up to 50 names at once, then poll until the job is completed or failed.
job = g.email.find_bulk(leads=[{"first_name": "Morgan", "last_name": "Lee", "domain": "salesforce.com"}])
done = g.email.wait_find_bulk(job.job_id)

# Email verification.
checked = g.email.validate(emails=["jordan.ellis@microsoft.com"])
```

- Retries with exponential backoff (configurable `max_retries`), only where a retry cannot charge twice:
  - a connection that never reached the API;
  - `429` and `503`;
  - any `5xx` or a broken connection on a `GET`.

  A billable `POST` that timed out, lost its connection after sending, or got `500`/`502`/`504` raises `RequestTimeoutError`, `ResponseLostError` or `ServerError` instead. The API may still finish it and charge it.
- Default timeout 1200 s (`DEFAULT_TIMEOUT`), the API's own limit.
- Typed errors: `InsufficientBalanceError` (402), `RateLimitError` (429), `AuthenticationError` (401), `ForbiddenError` (403)…
- Every response exposes its real USD cost: `resp.amount_charged`.
- Any endpoint, even future ones: `g.request("POST", "/search/database/companies/", json={...})`.

The client also keeps methods for endpoints that only accounts with lead data access can use. On other accounts they raise `ForbiddenError` with `code` `leads_off` in `err.body`, and nothing is charged.

Docs: https://docs.generect.com · Errors: https://docs.generect.com/api-reference/errors
