// One answer holds part of a list: `limit` entries of it, from `offset` on.
export type Page = Readonly<{ offset: number; limit: number }>;

// The page that holds a list from its first entry to its last.
export const WHOLE_LIST: Page = {
  offset: 0,
  limit: Number.POSITIVE_INFINITY,
};

// Cuts an answer out of the whole list and says what lies outside it, so
// that no answer ends silently.
export function pageOfList<T>(
  all: ReadonlyArray<T>,
  page: Page,
): Readonly<{
  // How many entries fit the question, in this answer or not.
  found: number;
  // The `offset` that returns the entries after this answer; null when the
  // answer reaches the end of the list.
  nextOffset: number | null;
  entries: ReadonlyArray<T>;
}> {
  const end = page.offset + page.limit;
  return {
    found: all.length,
    nextOffset: end < all.length ? end : null,
    entries: all.slice(page.offset, end),
  };
}
