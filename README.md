# anilist-gentle-client

A tiny, dependency-free [AniList](https://anilist.co) GraphQL client for Node.js that **plays nice with AniList's rate limits** and makes **long imports resumable**.

AniList allows 90 requests per minute (and only 30 when the API runs in degraded mode). Naive scripts hit `429 Too Many Requests` quickly, crash halfway through a 20,000-entry import, and start over from scratch. This client handles that for you.

## Features

- **Request spacing**: a minimum delay between requests (2.5 s by default, safe even in degraded mode).
- **429 handling**: waits for `Retry-After` (seconds or HTTP date) and retries.
- **Proactive pausing**: reads `X-RateLimit-Remaining` / `X-RateLimit-Reset` and waits *before* triggering a 429.
- **Retries with backoff** on network errors, 5xx responses and truncated bodies.
- **Optional validation**: pass any object with a `parse()` method (a Zod schema works as is).
- **Resumable pagination**: `paginate()` reports the last processed page so an interrupted import can pick up where it stopped.
- Zero runtime dependencies, typed, ESM.

## Install

```bash
npm install github:XAYZWI/anilist-gentle-client
```

## Usage

```ts
import { createAniListClient } from "anilist-gentle-client";

const anilist = createAniListClient({ log: console.log });

const data = await anilist(
  `query ($id: Int) { Media(id: $id, type: ANIME) { id title { romaji english } episodes } }`,
  { id: 21 },
);
```

With validation (for example with Zod):

```ts
import { z } from "zod";

const schema = z.object({ Media: z.object({ id: z.number(), episodes: z.number().nullable() }) });
const media = await anilist(QUERY, { id: 21 }, schema); // typed result
```

### Resumable import

```ts
import { createAniListClient, paginate } from "anilist-gentle-client";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const anilist = createAniListClient({ log: console.log });
const checkpoint = existsSync("checkpoint.txt") ? Number(readFileSync("checkpoint.txt", "utf8")) : 0;

let stop = false;
process.on("SIGINT", () => (stop = true)); // Ctrl+C stops cleanly after the current page

const result = await paginate(anilist, {
  query: `query ($page: Int, $perPage: Int) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage }
      media(type: ANIME, isAdult: false, sort: ID) { id title { romaji } }
    }
  }`,
  startAfterPage: checkpoint,
  select: (data) => ({ items: data.Page.media, pageInfo: data.Page.pageInfo }),
  onPage: async (page, items) => {
    await saveToDatabase(items);
    writeFileSync("checkpoint.txt", String(page)); // run the script again to resume from here
  },
  shouldStop: () => stop,
});

console.log(result); // { lastPage, done, pagesFetched }
```

## Options

| Option | Default | Description |
|---|---|---|
| `minIntervalMs` | `2500` | Minimum delay between two requests. |
| `maxRetries` | `5` | Attempts on network errors, 5xx and unreadable bodies (exponential backoff from 2 s). |
| `max429` | `10` | Consecutive 429 responses before giving up. |
| `timeoutMs` | `30000` | Per-request timeout. |
| `token` | none | OAuth access token, sent as `Authorization: Bearer`. |
| `url` | `https://graphql.anilist.co` | Endpoint override. |
| `log` | no-op | Receives human-readable messages about pauses and retries. |
| `fetch`, `sleep`, `now` | built-ins | Injectable for tests. |

Errors are thrown as `AniListError`, with the HTTP `status` when available.

## Origin

Extracted from the catalogue importer of a personal project, where it imports the full AniList anime catalogue (about 20,000 entries) and refreshes airing series hourly without hitting rate limits.

## License

MIT
