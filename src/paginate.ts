import type { AniListRequest, Parser } from "./client.js";

export type PageInfo = { hasNextPage?: boolean | null; currentPage?: number | null };

export type PaginateOptions<T> = {
  /** GraphQL query taking `$page` and `$perPage` variables and returning `Page { pageInfo, ... }`. */
  query: string;
  /** Extra variables sent with every page. */
  variables?: Record<string, unknown>;
  /** Items per page (AniList max: 50). Default: 50. */
  perPage?: number;
  /**
   * Last page already processed. Pass the value you saved from a previous run
   * to resume an interrupted import. Default: 0 (start from page 1).
   */
  startAfterPage?: number;
  /** Stop after this many pages (the run stays resumable). */
  maxPages?: number;
  /** Extracts the items and pageInfo from the response `data`. */
  select: (data: any) => { items: T[]; pageInfo?: PageInfo | null };
  /** Optional validator for the response `data`. */
  parser?: Parser<unknown>;
  /** Called after each page is handled: save `page` somewhere to resume later. */
  onPage?: (page: number, items: T[]) => void | Promise<void>;
  /** Return true to stop cleanly after the current page (e.g. on Ctrl+C). */
  shouldStop?: () => boolean;
};

export type PaginateResult = {
  /** Last page fully processed: feed it back as `startAfterPage` to resume. */
  lastPage: number;
  /** True when AniList reported no next page. */
  done: boolean;
  pagesFetched: number;
};

/**
 * Walks an AniList `Page` query page by page, with checkpointing.
 * Items are handed to `onPage` as they arrive, so memory stays flat even on 20,000-entry imports.
 */
export async function paginate<T>(request: AniListRequest, options: PaginateOptions<T>): Promise<PaginateResult> {
  const { query, variables = {}, perPage = 50, startAfterPage = 0, maxPages = Infinity, select, parser, onPage, shouldStop } = options;

  let page = startAfterPage;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    const next = page + 1;
    const vars = { ...variables, page: next, perPage };
    const data = parser ? await request(query, vars, parser) : await request(query, vars);
    const { items, pageInfo } = select(data);

    await onPage?.(next, items);
    page = next;
    pagesFetched++;

    if (!pageInfo?.hasNextPage || items.length === 0) return { lastPage: page, done: true, pagesFetched };
    if (shouldStop?.()) break;
  }

  return { lastPage: page, done: false, pagesFetched };
}
