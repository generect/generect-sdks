import { describe, expect, it } from "vitest";
import { Generect, InsufficientBalanceError, JobFailedError, RateLimitError } from "../src/index.js";

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function makeClient(handler: Handler, opts: Record<string, unknown> = {}) {
  const fetchFn = (async (url: any, init: any) => handler(String(url), init)) as typeof fetch;
  return new Generect({ apiKey: "test-key", fetch: fetchFn, backoffBaseMs: 0, ...opts });
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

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
