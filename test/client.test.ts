import { test } from "node:test";
import assert from "node:assert/strict";
import { AniListError, createAniListClient, paginate, parseRetryAfter } from "../src/index.js";

const okParser = {
  parse(data: unknown) {
    const d = data as { ok?: unknown };
    if (typeof d?.ok !== "boolean") throw new Error("ok must be a boolean");
    return d as { ok: boolean };
  },
};

function fakeClock() {
  let t = 1_000_000;
  const waits: number[] = [];
  return {
    waits,
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

test("Retry-After: seconds, HTTP date, missing", () => {
  assert.equal(parseRetryAfter("30", 0), 30_000);
  assert.equal(parseRetryAfter(new Date(90_000).toUTCString(), 0), 90_000);
  assert.equal(parseRetryAfter(null, 0), 60_000);
  assert.equal(parseRetryAfter("garbage", 0), 60_000);
});

test("429: waits for Retry-After then retries", async () => {
  const c = fakeClock();
  const responses = [json({}, 429, { "Retry-After": "42" }), json({ data: { ok: true } })];
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: async () => responses.shift()! });
  assert.deepEqual(await request("q", {}, okParser), { ok: true });
  assert.deepEqual(c.waits, [43_000]);
});

test("exhausted quota: next request waits for the reset", async () => {
  const c = fakeClock();
  const reset = String(Math.floor(c.now() / 1000) + 20);
  const responses = [
    json({ data: { ok: true } }, 200, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": reset }),
    json({ data: { ok: true } }),
  ];
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: async () => responses.shift()! });
  await request("q");
  await request("q");
  assert.equal(c.waits.length, 1);
  assert.ok(c.waits[0] >= 20_000 && c.waits[0] <= 21_000);
});

test("minimum spacing between requests", async () => {
  const c = fakeClock();
  const request = createAniListClient({ ...c, minIntervalMs: 700, fetch: async () => json({ data: { ok: true } }) });
  await request("q");
  await request("q");
  assert.deepEqual(c.waits, [700]);
});

test("5xx then success; gives up after too many failures", async () => {
  const c = fakeClock();
  const responses = [json({}, 503), json({ data: { ok: true } })];
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: async () => responses.shift()! });
  assert.deepEqual(await request("q", {}, okParser), { ok: true });

  const alwaysDown = createAniListClient({ ...c, minIntervalMs: 0, maxRetries: 3, fetch: async () => json({}, 500) });
  await assert.rejects(alwaysDown("q"), AniListError);
});

test("GraphQL errors and invalid data are rejected", async () => {
  const c = fakeClock();
  const gqlError = createAniListClient({ ...c, fetch: async () => json({ errors: [{ message: "Invalid" }] }, 400) });
  await assert.rejects(gqlError("q"), /Invalid/);
  const invalid = createAniListClient({ ...c, fetch: async () => json({ data: { ok: "yes" } }) });
  await assert.rejects(invalid("q", {}, okParser), /Unexpected/);
});

test("truncated body is retried like a network error", async () => {
  const c = fakeClock();
  const responses = [new Response('{"data": {', { status: 200 }), json({ data: { ok: true } })];
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: async () => responses.shift()! });
  assert.deepEqual(await request("q", {}, okParser), { ok: true });
  assert.deepEqual(c.waits, [2000]);
});

test("token is sent as a Bearer header", async () => {
  let auth: string | undefined;
  const request = createAniListClient({
    minIntervalMs: 0,
    token: "abc",
    fetch: async (_url, init) => {
      auth = (init?.headers as Record<string, string>).Authorization;
      return json({ data: {} });
    },
  });
  await request("q");
  assert.equal(auth, "Bearer abc");
});

function pagedFetch(totalPages: number, seen: number[]) {
  return async (_url: unknown, init?: RequestInit) => {
    const { variables } = JSON.parse(String(init?.body));
    seen.push(variables.page);
    return json({
      data: { Page: { pageInfo: { hasNextPage: variables.page < totalPages }, media: [{ id: variables.page }] } },
    });
  };
}

const select = (d: any) => ({ items: d.Page.media as { id: number }[], pageInfo: d.Page.pageInfo });

test("paginate: walks every page and reports done", async () => {
  const c = fakeClock();
  const seen: number[] = [];
  const ids: number[] = [];
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: pagedFetch(3, seen) });
  const result = await paginate(request, { query: "q", select, onPage: (_p, items) => void ids.push(...items.map((i) => i.id)) });
  assert.deepEqual(result, { lastPage: 3, done: true, pagesFetched: 3 });
  assert.deepEqual(ids, [1, 2, 3]);
});

test("paginate: maxPages stops early and startAfterPage resumes", async () => {
  const c = fakeClock();
  const seen: number[] = [];
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: pagedFetch(5, seen) });
  const first = await paginate(request, { query: "q", select, maxPages: 2 });
  assert.deepEqual(first, { lastPage: 2, done: false, pagesFetched: 2 });
  const second = await paginate(request, { query: "q", select, startAfterPage: first.lastPage });
  assert.deepEqual(second, { lastPage: 5, done: true, pagesFetched: 3 });
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test("paginate: shouldStop stops cleanly after the current page", async () => {
  const c = fakeClock();
  const request = createAniListClient({ ...c, minIntervalMs: 0, fetch: pagedFetch(10, []) });
  let calls = 0;
  const result = await paginate(request, { query: "q", select, shouldStop: () => ++calls >= 2 });
  assert.deepEqual(result, { lastPage: 2, done: false, pagesFetched: 2 });
});
