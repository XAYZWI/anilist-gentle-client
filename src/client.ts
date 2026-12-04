export const ANILIST_URL = "https://graphql.anilist.co";

export class AniListError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AniListError";
  }
}

/** Anything with a `parse` method (a Zod schema, Valibot wrapper, or your own validator). */
export type Parser<T> = { parse: (data: unknown) => T };

export type ClientOptions = {
  /** Minimum delay between two requests, in ms. AniList allows 90 req/min (30 when degraded). Default: 2500. */
  minIntervalMs?: number;
  /** Max attempts on network errors, 5xx and unreadable bodies. Default: 5. */
  maxRetries?: number;
  /** Max consecutive 429 responses before giving up. Default: 10. */
  max429?: number;
  /** Per-request timeout, in ms. Default: 30000. */
  timeoutMs?: number;
  /** Optional OAuth access token, sent as a Bearer token. */
  token?: string;
  /** Override the endpoint (useful for tests or proxies). */
  url?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Converts a Retry-After header (seconds or HTTP date) to milliseconds.
 * Falls back to 60 s when the header is missing or unreadable.
 */
export function parseRetryAfter(value: string | null, now: number): number {
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const date = Date.parse(value);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  return 60_000;
}

export type AniListRequest = {
  <T>(query: string, variables: Record<string, unknown>, parser: Parser<T>): Promise<T>;
  (query: string, variables?: Record<string, unknown>): Promise<unknown>;
};

/**
 * Creates a rate-limit-aware AniList GraphQL client:
 * - spaces requests by `minIntervalMs`;
 * - waits for Retry-After on 429;
 * - pauses until X-RateLimit-Reset when the remaining quota hits 0 or 1;
 * - retries network errors, 5xx and truncated bodies with exponential backoff;
 * - optionally validates `data` with any parser exposing `parse()`.
 */
export function createAniListClient(options: ClientOptions = {}): AniListRequest {
  const {
    minIntervalMs = 2500,
    maxRetries = 5,
    max429 = 10,
    timeoutMs = 30_000,
    token,
    url = ANILIST_URL,
    fetch: fetchFn = globalThis.fetch,
    sleep = defaultSleep,
    now = Date.now,
    log = () => {},
  } = options;

  let nextAllowedAt = 0;

  async function waitTurn() {
    const remaining = nextAllowedAt - now();
    if (remaining > 0) await sleep(remaining);
  }

  async function request(query: string, variables: Record<string, unknown> = {}, parser?: Parser<unknown>) {
    let failures = 0;
    let waits429 = 0;

    const retryOrThrow = async (message: string, status?: number) => {
      failures++;
      if (failures >= maxRetries) throw new AniListError(message, status);
      const pause = 2000 * 2 ** (failures - 1);
      log(`${message} Retrying in ${pause / 1000} s.`);
      await sleep(pause);
    };

    for (;;) {
      await waitTurn();
      nextAllowedAt = now() + minIntervalMs;

      const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      let response: Response;
      try {
        response = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        await retryOrThrow(`AniList unreachable: ${(error as Error).message}.`);
        continue;
      }

      if (response.status === 429) {
        waits429++;
        await response.body?.cancel();
        if (waits429 > max429) throw new AniListError("AniList keeps rejecting requests (429).", 429);
        const pause = parseRetryAfter(response.headers.get("retry-after"), now()) + 1000;
        log(`Rate limited (429), pausing ${Math.ceil(pause / 1000)} s.`);
        await sleep(pause);
        continue;
      }

      if (response.status >= 500) {
        await response.body?.cancel();
        await retryOrThrow(`AniList unavailable (HTTP ${response.status}).`, response.status);
        continue;
      }

      const body = (await response.json().catch(() => null)) as {
        data?: unknown;
        errors?: { message?: string }[];
      } | null;

      if (!body) {
        await retryOrThrow(`Unreadable AniList response (HTTP ${response.status}).`, response.status);
        continue;
      }

      if (!response.ok || body.errors?.length) {
        const message = body.errors?.map((e) => e.message).join("; ") || "unexpected response";
        throw new AniListError(`AniList rejected the request (HTTP ${response.status}): ${message}`, response.status);
      }

      // Quota almost exhausted: wait for the announced reset instead of triggering a 429.
      if (response.headers.has("x-ratelimit-remaining") && Number(response.headers.get("x-ratelimit-remaining")) <= 1) {
        const reset = Number(response.headers.get("x-ratelimit-reset"));
        const pause = Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - now()) + 1000 : 60_000;
        log(`AniList quota exhausted, next request in ${Math.ceil(pause / 1000)} s.`);
        nextAllowedAt = Math.max(nextAllowedAt, now() + pause);
      }

      if (!parser) return body.data;
      try {
        return parser.parse(body.data);
      } catch (error) {
        throw new AniListError(`Unexpected AniList response: ${String((error as Error).message).slice(0, 500)}`);
      }
    }
  }

  return request as AniListRequest;
}
