/**
 * Opt-in pagination helpers.
 * When `page` or `limit` query parameters are omitted, `enabled` is false so
 * routes preserve their original flat-array JSON responses.
 */

export function parsePagination(query = {}, { defaultLimit = 20, maxLimit = 100 } = {}) {
  const hasPage = query.page !== undefined && query.page !== '';
  const hasLimit = query.limit !== undefined && query.limit !== '';
  if (!hasPage && !hasLimit) {
    return { enabled: false, page: 1, limit: defaultLimit, offset: 0 };
  }

  const parsedPage = parseInt(query.page, 10);
  const parsedLimit = parseInt(query.limit, 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(maxLimit, parsedLimit)
    : defaultLimit;
  const offset = (page - 1) * limit;

  return { enabled: true, page, limit, offset };
}

export function buildPaginatedResponse(data, total, { page, limit }) {
  const safeTotal = Number.isFinite(Number(total)) ? Number(total) : data.length;
  return {
    data,
    pagination: {
      page,
      limit,
      total: safeTotal,
      totalPages: Math.max(1, Math.ceil(safeTotal / limit)),
    },
  };
}
