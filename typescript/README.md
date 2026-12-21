# @generect/sdk (TypeScript)

Search and enrich companies, find a work email from a first name, a last name and a company domain, and verify emails with the [Generect API](https://docs.generect.com).

```bash
npm install @generect/sdk
```

```ts
import { Generect } from "@generect/sdk";

const g = new Generect({ apiKey: process.env.GENERECT_API_KEY! });

// Company search. Database counts are free; rows are billed per row.
const filters = { industries: ["Software Development"], headcounts: ["51-200"], locations: ["Germany"] };
const count = await g.search.databaseCompaniesCount(filters);
const companies = await g.search.databaseCompanies({ ...filters, limit_by: 10 });
console.log(companies.data, "cost:", companies.meta?.amount_charged, "USD");

// Company enrichment by domain. A company that is not found is free.
const company = await g.enrich.databaseCompany({ domain: "microsoft.com" });

// Work email from a first name, a last name and a company domain. Billed only if a valid email is found.
const email = await g.email.find({ first_name: "Jordan", last_name: "Ellis", domain: "microsoft.com" });

// Up to 50 names at once, then poll until the job is completed or failed.
const job = await g.email.findBulk([{ first_name: "Morgan", last_name: "Lee", domain: "salesforce.com" }]);
const done = await g.email.waitFindBulk(job.meta!.job_id as string);

// Email verification.
const checked = await g.email.validate(["jordan.ellis@microsoft.com"]);
```

- Retries with exponential backoff, only where a retry cannot charge twice:
  - a connection that never reached the API;
  - `429` and `503`;
  - any `5xx` or a broken connection on a `GET`.

  A billable `POST` that timed out, lost its connection after sending, or got `500`/`502`/`504` throws `RequestTimeoutError`, `ResponseLostError` or `ServerError` instead. The API may still finish it and charge it.
- Default timeout 1200 s (`DEFAULT_TIMEOUT_MS`), the API's own limit.
- Typed errors: `InsufficientBalanceError` (402), `RateLimitError` (429), `AuthenticationError` (401), `ForbiddenError` (403)…
- Every response exposes its real USD cost: `resp.meta?.amount_charged`.
- Works on Node ≥18, edge runtimes, and browsers (bring your own fetch if needed).

The client also keeps methods for endpoints that only accounts with lead data access can use. On other accounts they throw `ForbiddenError` with `code` `leads_off` in `err.body`, and nothing is charged.

Docs: https://docs.generect.com · Errors: https://docs.generect.com/api-reference/errors
