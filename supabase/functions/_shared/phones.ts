import { supabaseAdmin } from "./supabaseAdmin.ts";
import { normalizePhone } from "./whatsapp.ts";

const PAGE = 1000;

/**
 * Reads every row of a query. The API returns at most 1000 rows per request,
 * so the query is repeated page by page. The query must have a stable order.
 */
export async function fetchAll<T>(
  page: (
    from: number,
    to: number,
  ) => PromiseLike<{
    data: T[] | null;
    error: { message: string } | null;
  }>,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    all.push(...(data ?? []));
    if ((data?.length ?? 0) < PAGE) return all;
  }
}

/** Every usable number of a company, main number first, without repeats. */
export const companyPhones = (company: {
  phone_number?: string | null;
  extra_phones?: string[] | null;
}): string[] => [
  ...new Set(
    [company.phone_number, ...(company.extra_phones ?? [])]
      .map((p) => normalizePhone(p))
      .filter((p): p is string => !!p),
  ),
];

/** The id of the company that owns this (normalized) number. */
export async function companyIdByPhone(phone: string): Promise<number | null> {
  const { data, error } = await supabaseAdmin.rpc("company_id_by_phone", {
    p: phone,
  });
  if (error) throw new Error(error.message);
  return (data as number | null) ?? null;
}
