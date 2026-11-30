/** Thin fetch-based client for the Generect Live API (Node >=18 / edge / browser).
 *
 * - Endpoint methods mirror the documented API 1:1; bodies are sent verbatim,
 *   so new API fields work without an SDK update.
 * - 429/5xx retried with exponential backoff + jitter; other 4xx throw typed errors.
 * - Bulk helpers poll jobs until `completed` / `error` (data is null until completed).
 * - Every response exposes its real USD cost via `meta.amount_charged`.
 */

import { errorFor, JobFailedError, JobTimeoutError, RequestTimeoutError, ResponseLostError } from "./errors.js";
import { CLIENT_ID } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.generect.com/api/v1";

/** Whole-request timeout, ms.
 *
 * Matched to how long the API itself will keep a request (its workers time out
 * at 1200s), because the cost of giving up early is not a slow script — it is
 * a bill. A billable operation that finishes server-side is charged whether or
 * not the caller was still listening, and `/preview/leads/` alone has run
 * p95 576s with a measured worst case of 819s. The old 300s default abandoned
 * those calls and charged for them anyway.
 */
export const DEFAULT_TIMEOUT_MS = 1_200_000;

export interface ApiResponse<T = unknown> {
  data?: T;
  meta?: { status?: string; job_id?: string; amount_charged?: number; [k: string]: unknown };
  [k: string]: unknown;
}

export interface GenerectOptions {
  apiKey?: string;
  baseUrl?: string;
  /** Whole-request timeout, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  fetch?: typeof globalThis.fetch;
}

interface WaitOptions {
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}

type Body = Record<string, unknown>;


/** `AbortSignal.timeout` rejects with a DOMException named TimeoutError; some
 *  runtimes surface a plain Error with the same name. Both mean "we stopped
 *  listening", which is the case that must not be retried. */
function isTimeout(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { name?: string }).name === "TimeoutError";
}

/** Methods that never start billable work, so sending one again costs nothing. */
const SAFE_TO_RESEND = new Set(["GET", "HEAD", "OPTIONS"]);
/** Answers that mean the API did not do the work (rate limited, unavailable):
 *  every method may be retried on these. */
const RETRY_ANY_METHOD = new Set([429, 503]);
/** Socket errors that happen before a request is sent: name resolution, a
 *  refused connection, a connection that could not be opened in time. */
const NEVER_SENT_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
]);

/** Node's fetch reports "fetch failed" and puts the socket error on `cause`. */
function neverSent(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = err?.cause?.code ?? err?.code;
  return typeof code === "string" && NEVER_SENT_CODES.has(code);
}

export class Generect {
  private baseUrl: string;
  private headers: Record<string, string>;
  private timeoutMs: number;
  private maxRetries: number;
  private backoffBaseMs: number;
  private backoffCapMs: number;
  private fetchFn: typeof globalThis.fetch;

  constructor(opts: GenerectOptions = {}) {
    const apiKey = opts.apiKey ?? (globalThis as any).process?.env?.GENERECT_API_KEY;
    if (!apiKey) throw new Error("apiKey is required (or set GENERECT_API_KEY)");
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.headers = {
      Authorization: `Token ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": CLIENT_ID,
      // Which of Generect's own clients this is, so a charge in the ledger can
      // be attributed to the SDK rather than to raw API traffic.
      "X-Generect-Client": CLIENT_ID,
    };
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = opts.maxRetries ?? 3;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
    this.backoffCapMs = opts.backoffCapMs ?? 30_000;
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** Escape hatch: call any endpoint. `path` must end with `/`. */
  async request<T = unknown>(method: string, path: string, json?: Body): Promise<ApiResponse<T>> {
    const body =
      json === undefined
        ? undefined
        : JSON.stringify(Object.fromEntries(Object.entries(json).filter(([, v]) => v !== undefined && v !== null)));
    // A POST starts billable work the moment it reaches the API, and the API
    // charges it when it completes, whoever is still listening. So it is sent
    // again only when it provably did not reach the API (or the API said it did
    // no work); a GET can always be sent again.
    const resendSafe = SAFE_TO_RESEND.has(method.toUpperCase());
    for (let attempt = 0; ; attempt++) {
      let resp: Response;
      try {
        resp = await this.fetchFn(this.baseUrl + path, {
          method,
          headers: this.headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        // A timeout is never retried. The request was sent, the API may be
        // finishing it right now, and a billable operation is charged on
        // completion — so a retry here buys the same answer a second time.
        if (isTimeout(e)) throw new RequestTimeoutError(this.timeoutMs);
        // Any other network failure is retried for a POST only when the request
        // never left (DNS, refused, connect timeout). A reset or a closed socket
        // can come after the API got it, and then nobody knows whether it is
        // doing the work.
        if (!resendSafe && !neverSent(e)) throw new ResponseLostError(e);
        if (attempt >= this.maxRetries) throw e;
        await this.sleep(attempt, null);
        continue;
      }
      if (resp.ok) {
        const parsed = (await resp.json().catch(() => ({}))) as unknown;
        return (typeof parsed === "object" && parsed !== null ? parsed : { data: parsed }) as ApiResponse<T>;
      }
      // 500/502/504 on a POST can come after the work started (a gateway timing
      // out on a long request is a 504 while the API keeps going), so only 429
      // and 503 are retried for every method.
      const retryable = RETRY_ANY_METHOD.has(resp.status) || (resendSafe && resp.status >= 500);
      if (retryable && attempt < this.maxRetries) {
        await this.sleep(attempt, resp.headers.get("Retry-After"));
        continue;
      }
      const errBody = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
      throw errorFor(resp.status, errBody?.detail ?? null, errBody);
    }
  }

  private async sleep(attempt: number, retryAfter: string | null): Promise<void> {
    let ms: number;
    if (retryAfter && !Number.isNaN(Number(retryAfter))) {
      ms = Math.min(Number(retryAfter) * 1000, this.backoffCapMs);
    } else {
      const base = Math.min(this.backoffBaseMs * 2 ** attempt, this.backoffCapMs);
      ms = base + Math.random() * (base / 4);
    }
    await new Promise((r) => setTimeout(r, ms));
  }

  private async waitJob(pollPath: string, jobId: string, o: WaitOptions = {}): Promise<ApiResponse> {
    const deadline = Date.now() + (o.waitTimeoutMs ?? 600_000);
    let interval = o.pollIntervalMs ?? 2000;
    for (;;) {
      const body = await this.request("GET", pollPath);
      const status = body.meta?.status ?? (body as Body).status;
      if (status === "completed") return body;
      if (status === "error" || status === "failed") throw new JobFailedError(jobId, body as Body);
      if (Date.now() >= deadline) throw new JobTimeoutError(`job ${jobId} still '${status}'`);
      await new Promise((r) => setTimeout(r, interval));
      interval = Math.min(interval * 1.5, 10_000);
    }
  }

  // ---- search (database counts are free; realtime counts are billed) ----
  search = {
    databaseLeads: (f: Body) => this.request("POST", "/search/database/leads/", f),
    databaseLeadsCount: (f: Body) => this.request("POST", "/search/database/leads/count/", f),
    realtimeLeads: (f: Body) => this.request("POST", "/search/realtime/leads/", f),
    realtimeLeadsCount: (f: Body) => this.request("POST", "/search/realtime/leads/count/", f),
    databaseCompanies: (f: Body) => this.request("POST", "/search/database/companies/", f),
    databaseCompaniesCount: (f: Body) => this.request("POST", "/search/database/companies/count/", f),
    realtimeCompanies: (f: Body) => this.request("POST", "/search/realtime/companies/", f),
    realtimeCompaniesCount: (f: Body) => this.request("POST", "/search/realtime/companies/count/", f),
    databaseCompanyLeads: (f: Body) => this.request("POST", "/search/database/company-leads/", f),
    databaseCompanyLeadsCount: (f: Body) => this.request("POST", "/search/database/company-leads/count/", f),
    realtimeCompanyLeads: (f: Body) => this.request("POST", "/search/realtime/company-leads/", f),
  };

  // ---- enrich (No Data No Charge; bulk max 50 items) ----
  enrich = {
    databaseLead: (b: Body) => this.request("POST", "/enrich/database/lead/", b),
    realtimeLead: (b: Body) => this.request("POST", "/enrich/realtime/lead/", b),
    databaseCompany: (b: Body) => this.request("POST", "/enrich/database/company/", b),
    realtimeCompany: (b: Body) => this.request("POST", "/enrich/realtime/company/", b),
    databaseLeadsBulk: (items: Body[], extra: Body = {}) =>
      this.request("POST", "/enrich/database/leads/bulk/", { items, ...extra }),
    realtimeLeadsBulk: (items: Body[], extra: Body = {}) =>
      this.request("POST", "/enrich/realtime/leads/bulk/", { items, ...extra }),
    databaseCompaniesBulk: (items: Body[], extra: Body = {}) =>
      this.request("POST", "/enrich/database/companies/bulk/", { items, ...extra }),
    realtimeCompaniesBulk: (items: Body[], extra: Body = {}) =>
      this.request("POST", "/enrich/realtime/companies/bulk/", { items, ...extra }),
    leadsBulkStatus: (jobId: string) => this.request("GET", `/enrich/leads/bulk/${jobId}/`),
    companiesBulkStatus: (jobId: string) => this.request("GET", `/enrich/companies/bulk/${jobId}/`),
    waitLeadsBulk: (jobId: string, o?: WaitOptions) => this.waitJob(`/enrich/leads/bulk/${jobId}/`, jobId, o),
    waitCompaniesBulk: (jobId: string, o?: WaitOptions) => this.waitJob(`/enrich/companies/bulk/${jobId}/`, jobId, o),
  };

  // ---- email (finder bills valid-found only; validation bills per email) ----
  email = {
    find: (b: Body) => this.request("POST", "/email/find/", b),
    findBulk: (leads: Body[], extra: Body = {}) => this.request("POST", "/email/find/bulk/", { leads, ...extra }),
    findBulkStatus: (jobId: string) => this.request("GET", `/email/find/bulk/${jobId}/`),
    waitFindBulk: (jobId: string, o?: WaitOptions) => this.waitJob(`/email/find/bulk/${jobId}/`, jobId, o),
    validate: (emails: string[], extra: Body = {}) => this.request("POST", "/email/validate/", { emails, ...extra }),
  };

  // ---- phone (billed per found phone) ----
  phone = {
    find: (b: Body) => this.request("POST", "/phone/find/", b),
    findBulk: (leads: Body[], extra: Body = {}) => this.request("POST", "/phone/find/bulk/", { leads, ...extra }),
    findBulkStatus: (jobId: string) => this.request("GET", `/phone/find/bulk/${jobId}/`),
    waitFindBulk: (jobId: string, o?: WaitOptions) => this.waitJob(`/phone/find/bulk/${jobId}/`, jobId, o),
  };

  preview = {
    leads: (f: Body) => this.request("POST", "/preview/leads/", f),
    leadsCount: (f: Body) => this.request("POST", "/preview/leads/count/", f),
  };

  accounts = {
    me: () => this.request("GET", "/accounts/me/"),
    usage: () => this.request("GET", "/accounts/usage/"),
    transactions: () => this.request("GET", "/accounts/transactions/"),
  };

  webhooks = {
    list: () => this.request("GET", "/webhooks/"),
    create: (b: Body) => this.request("POST", "/webhooks/", b),
    get: (id: string) => this.request("GET", `/webhooks/${id}/`),
    update: (id: string, b: Body) => this.request("PATCH", `/webhooks/${id}/`, b),
    delete: (id: string) => this.request("DELETE", `/webhooks/${id}/`),
    test: (id: string) => this.request("POST", `/webhooks/${id}/test/`),
  };
}
