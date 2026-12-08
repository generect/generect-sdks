import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  DEFAULT_TIMEOUT_MS,
  Generect,
  InsufficientBalanceError,
  JobFailedError,
  RateLimitError,
  RequestTimeoutError,
  ResponseLostError,
  ServerError,
} from "../src/index.js";
import { CLIENT_ID, VERSION } from "../src/version.js";

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function makeClient(handler: Handler, opts: Record<string, unknown> = {}) {
  const fetchFn = (async (url: any, init: any) => handler(String(url), init)) as typeof fetch;
  return new Generect({ apiKey: "test-key", fetch: fetchFn, backoffBaseMs: 0, ...opts });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** What Node's fetch throws on a network failure: "fetch failed" with the socket error on `cause`. */
const fetchFailed = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

describe("Generect client", () => {
  it("sends Token auth to the right URL and drops null fields", async () => {
    let seenUrl = "", seenAuth = "", seenBody = "";
    const g = makeClient((url, init) => {
      seenUrl = url;
      seenAuth = (init.headers as Record<string, string>).Authorization;
      seenBody = String(init.body);
      return json(200, { data: [], meta: { amount_charged: 0 } });
    });
    await g.search.databaseLeads({ job_titles: ["cto"], locations: null, per_page: 5 });
    expect(seenUrl).toBe("https://api.generect.com/api/v1/search/database/leads/");
    expect(seenAuth).toBe("Token test-key");
    expect(seenBody).toContain("job_titles");
    expect(seenBody).not.toContain("locations");
  });

  it("retries 429 then succeeds", async () => {
    let n = 0;
    const g = makeClient(() =>
      ++n === 1
        ? json(429, { status: "error", status_code: 429, detail: "Too Many Requests" })
        : json(200, { data: [{ id: "x" }], meta: { amount_charged: 0.0067 } }),
    );
    const resp = await g.search.databaseLeads({ job_titles: ["cto"] });
    expect(n).toBe(2);
    expect(resp.meta?.amount_charged).toBe(0.0067);
  });

  it("throws RateLimitError after retries exhausted", async () => {
    const g = makeClient(
      () => json(429, { status: "error", status_code: 429, detail: "Too Many Requests" }),
      { maxRetries: 1 },
    );
    await expect(g.enrich.realtimeLead({ linkedin_url: "x" })).rejects.toBeInstanceOf(RateLimitError);
  });

  it("maps 402 to InsufficientBalanceError without retrying", async () => {
    let n = 0;
    const g = makeClient(() => {
      n++;
      return json(402, { status: "error", status_code: 402, detail: "Insufficient funds in the account." });
    });
    await expect(g.email.find({ lead_id: "abc" })).rejects.toBeInstanceOf(InsufficientBalanceError);
    expect(n).toBe(1);
  });

  it("waitFindBulk polls until completed", async () => {
    const states = [
      { data: null, meta: { status: "pending" } },
      { data: null, meta: { status: "processing" } },
      { data: [{ valid_email: "a@b.co" }], meta: { status: "completed" } },
    ];
    let i = 0;
    const g = makeClient((url) => {
      expect(url).toContain("/email/find/bulk/j1/");
      return json(200, states[i++]);
    });
    const resp = await g.email.waitFindBulk("j1", { waitTimeoutMs: 5000, pollIntervalMs: 0 });
    expect(resp.meta?.status).toBe("completed");
  });

  it("waitLeadsBulk throws JobFailedError on error status", async () => {
    const g = makeClient(() => json(200, { data: null, meta: { status: "error" } }));
    await expect(g.enrich.waitLeadsBulk("j2", { waitTimeoutMs: 5000, pollIntervalMs: 0 })).rejects.toBeInstanceOf(
      JobFailedError,
    );
  });
});

describe("compat shim", () => {
  it("maps 400 + insufficient-funds detail to InsufficientBalanceError", async () => {
    const g = makeClient(() =>
      json(400, { status: "error", status_code: 400, detail: "Insufficient funds in the account." }),
    );
    await expect(g.email.find({ lead_id: "abc" })).rejects.toBeInstanceOf(InsufficientBalanceError);
  });
});

/* ── Timeouts (2026-09-19) ───────────────────────────────────────────────
 *
 * The old default gave up after 300s while the API keeps a request for up to
 * 1200s, and a network failure — including that timeout — was retried. Both
 * halves cost money: `/preview/leads/` has run p95 576s, so the client
 * abandoned calls the API went on to finish and bill, then sent them again.
 */
describe("timeouts", () => {
  it("waits as long as the API is willing to work, not 300s", async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(1_200_000);
    let seenSignal: AbortSignal | undefined;
    const g = makeClient((_url, init) => {
      seenSignal = init.signal as AbortSignal;
      return json(200, { data: [] });
    });
    await g.search.databaseLeads({ job_titles: ["cto"] });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
  });

  it("does not send a billable request again after giving up on it", async () => {
    let calls = 0;
    const g = makeClient(() => {
      calls++;
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    });
    await expect(g.search.realtimeLeads({ job_titles: ["cto"] })).rejects.toBeInstanceOf(
      RequestTimeoutError,
    );
    expect(calls).toBe(1);
  });

  it("says what a timeout means for the bill", async () => {
    const g = makeClient(() => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    });
    await expect(g.preview.leads({ job_titles: ["cto"] })).rejects.toThrow(/charged when it completes|is charged/i);
  });

  it("still retries a connection that never reached the API", async () => {
    let calls = 0;
    const g = makeClient(() => {
      if (++calls === 1) throw fetchFailed("ECONNREFUSED");
      return json(200, { data: [{ id: "x" }] });
    });
    const resp = await g.search.databaseLeads({ job_titles: ["cto"] });
    expect(calls).toBe(2);
    expect(resp.data).toBeTruthy();
  });

  it("tells the API which client it is", async () => {
    let headers: Record<string, string> = {};
    const g = makeClient((_url, init) => {
      headers = init.headers as Record<string, string>;
      return json(200, { data: [] });
    });
    await g.search.databaseLeads({ job_titles: ["cto"] });
    expect(headers["X-Generect-Client"]).toBe(CLIENT_ID);
    expect(headers["User-Agent"]).toBe(CLIENT_ID);
  });
});

/* ── Only a retry that cannot charge twice (PRO-2246, 2026-11-30) ─────────
 *
 * A POST starts billable work the moment it reaches the API. The timeout fix
 * above stopped one way of paying twice; a connection that breaks after the
 * request went out, and a 500/502/504 from the API or its gateway, still sent
 * the same POST up to 4 times. Now a POST is sent again only when it provably
 * did not reach the API, or the API said it did nothing (429, 503).
 */
describe("billable retries", () => {
  for (const code of ["ECONNRESET", "UND_ERR_SOCKET"]) {
    it(`does not send a POST again when the connection breaks after sending (${code})`, async () => {
      let calls = 0;
      const g = makeClient(() => {
        calls++;
        throw fetchFailed(code);
      });
      const err = await g.search.realtimeLeads({ job_titles: ["cto"] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ResponseLostError);
      expect(String((err as Error).message)).toMatch(/charged when it completes/);
      expect(calls).toBe(1);
    });
  }

  for (const status of [500, 502, 504]) {
    it(`does not send a POST again after ${status}`, async () => {
      let calls = 0;
      const g = makeClient(() => {
        calls++;
        return json(status, { status: "error", status_code: status, detail: "x" });
      });
      await expect(g.email.find({ lead_id: "abc" })).rejects.toBeInstanceOf(ServerError);
      expect(calls).toBe(1);
    });
  }

  it("retries a POST when the API says it is unavailable (503)", async () => {
    let calls = 0;
    const g = makeClient(() =>
      ++calls === 1
        ? json(503, { status: "error", status_code: 503, detail: "x" })
        : json(200, { data: [{ id: "x" }] }),
    );
    await g.search.realtimeLeads({ job_titles: ["cto"] });
    expect(calls).toBe(2);
  });

  it("retries a GET after a gateway error and a broken connection", async () => {
    let calls = 0;
    const g = makeClient((_url, init) => {
      expect(init.method).toBe("GET");
      calls++;
      if (calls === 1) return json(502, {});
      if (calls === 2) throw fetchFailed("ECONNRESET");
      return json(200, { data: [{ valid_email: "a@b.co" }], meta: { status: "completed" } });
    });
    const resp = await g.email.waitFindBulk("j1", { waitTimeoutMs: 5000, pollIntervalMs: 0 });
    expect(resp.meta?.status).toBe("completed");
    expect(calls).toBe(3);
  });
});

describe("version", () => {
  it("matches package.json, so the User-Agent cannot go stale", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(VERSION).toBe(pkg.version);
  });
});
