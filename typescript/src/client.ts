/** Thin fetch-based client for the Generect Live API (Node >=18 / edge / browser).
 *
 * - Endpoint methods mirror the documented API 1:1; bodies are sent verbatim,
 *   so new API fields work without an SDK update.
 * - 429/5xx retried with exponential backoff + jitter; other 4xx throw typed errors.
 * - Bulk helpers poll jobs until `completed` / `error` (data is null until completed).
 * - Every response exposes its real USD cost via `meta.amount_charged`.
 */

import { errorFor, JobFailedError, JobTimeoutError } from "./errors.js";

export const DEFAULT_BASE_URL = "https://api.generect.com/api/v1";

export interface ApiResponse<T = unknown> {
  data?: T;
  meta?: { status?: string; job_id?: string; amount_charged?: number; [k: string]: unknown };
  [k: string]: unknown;
}

export interface GenerectOptions {
  apiKey?: string;
  baseUrl?: string;
  /** whole-request timeout, ms (realtime search can take up to ~300s) */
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
      "User-Agent": "generect-js/0.1.1",
    };
    this.timeoutMs = opts.timeoutMs ?? 300_000;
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
        if (attempt >= this.maxRetries) throw e;
        await this.sleep(attempt, null);
        continue;
      }
      if (resp.ok) {
        const parsed = (await resp.json().catch(() => ({}))) as unknown;
        return (typeof parsed === "object" && parsed !== null ? parsed : { data: parsed }) as ApiResponse<T>;
      }
      const retryable = resp.status === 429 || resp.status >= 500;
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
