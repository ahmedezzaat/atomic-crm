import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, OptionsMiddleware } from "../_shared/cors.ts";
import { createErrorResponse } from "../_shared/utils.ts";
import { AuthMiddleware, UserMiddleware } from "../_shared/authentication.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { getSecret, setSecret } from "../_shared/integrationSecrets.ts";
import { normalizePhone } from "../_shared/whatsapp.ts";
import { companyPhones, fetchAll } from "../_shared/phones.ts";

// "Find leads": search Google Maps (Places API, Text Search) for businesses and
// import the ones the user ticks as companies. Prospects found this way have
// not opted in, so no automatic WhatsApp is sent. Imports create the company
// only (no deal, no task): a deal is opened later, when the lead shows interest.
// Each search is remembered (query, date, count) so nobody pays twice by accident.
const PLACES_URL =
  Deno.env.get("GOOGLE_PLACES_URL") ??
  "https://places.googleapis.com/v1/places:searchText";
const SOURCE = "google-maps";
const FIELDS = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.nationalPhoneNumber",
  "places.internationalPhoneNumber",
  "places.websiteUri",
  "places.rating",
  "places.userRatingCount",
  "places.googleMapsUri",
  "places.businessStatus",
  "nextPageToken",
].join(",");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
const str = (v: unknown, max = 300) =>
  String(v ?? "")
    .trim()
    .slice(0, max);

// Egyptian numbers come from Google in national form (01x...), assume +20.
const toE164 = (national?: string, international?: string) => {
  const raw = international || national || "";
  if (!raw) return null;
  let digits = raw.replace(/[^\d+]/g, "");
  if (!digits.startsWith("+")) {
    digits = digits.startsWith("0") ? `+20${digits.slice(1)}` : `+${digits}`;
  }
  return normalizePhone(digits) ? `+${normalizePhone(digits)}` : null;
};

async function ensureLeadSource() {
  const { data } = await supabaseAdmin
    .from("configuration")
    .select("config")
    .eq("id", 1)
    .maybeSingle();
  const config = (data?.config ?? {}) as Record<string, any>;
  const sources: { value: string; label: string }[] =
    config.companyLeadSources ?? [{ value: "nara", label: "NARA" }];
  if (sources.some((s) => s.value === SOURCE)) return;
  await supabaseAdmin.from("configuration").upsert({
    id: 1,
    config: {
      ...config,
      companyLeadSources: [...sources, { value: SOURCE, label: "Google Maps" }],
    },
  });
}

/**
 * Adds an area to the cities list in Settings so companies can be filtered and
 * edited with it later. Returns the new list, or null when nothing changed.
 * Only touches a configuration that was already saved from Settings.
 */
async function saveCity(city: string) {
  const { data: row } = await supabaseAdmin
    .from("configuration")
    .select("config")
    .eq("id", 1)
    .maybeSingle();
  const config = row?.config as Record<string, unknown> | undefined;
  const cities = config?.companyCities;
  if (!config || !Array.isArray(cities)) return null;
  const same = (c: { label?: string }) =>
    String(c.label ?? "")
      .trim()
      .toLowerCase() === city.toLowerCase();
  if (cities.some(same)) return null;
  const next = [
    ...cities,
    {
      value: city
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, ""),
      label: city,
    },
  ];
  const { error } = await supabaseAdmin
    .from("configuration")
    .update({ config: { ...config, companyCities: next } })
    .eq("id", 1);
  return error ? null : next;
}

/** The Sector value in Settings whose label matches (e.g. "Broker" -> "broker"). */
async function sectorValue(label: string) {
  if (!label) return null;
  const { data: row } = await supabaseAdmin
    .from("configuration")
    .select("config")
    .eq("id", 1)
    .maybeSingle();
  const sectors = (row?.config as Record<string, unknown> | undefined)
    ?.companySectors;
  if (!Array.isArray(sectors)) return null;
  const found = sectors.find(
    (x) =>
      String(x?.label ?? "")
        .trim()
        .toLowerCase() === label.toLowerCase(),
  );
  return found?.value ? String(found.value) : null;
}

async function ensureTag(name: string): Promise<number> {
  const { data: found } = await supabaseAdmin
    .from("company_tags")
    .select("id")
    .eq("name", name)
    .maybeSingle();
  if (found) return found.id;
  const { data } = await supabaseAdmin
    .from("company_tags")
    .insert({ name, color: "#c5dedd" })
    .select("id")
    .single();
  return data!.id;
}

Deno.serve((req: Request) =>
  OptionsMiddleware(req, async (req) =>
    AuthMiddleware(req, async (req) =>
      UserMiddleware(req, async (req, user) => {
        if (req.method !== "POST") {
          return createErrorResponse(405, "Method Not Allowed");
        }
        const { data: sale } = await supabaseAdmin
          .from("sales")
          .select("id,administrator")
          .eq("user_id", user!.id)
          .maybeSingle();
        if (!sale) return createErrorResponse(403, "Not a CRM user");

        const body = await req.json().catch(() => ({}));
        const key = await getSecret("google_places_key");

        if (body.action === "status") {
          return json({ configured: !!key, hint: key ? key.slice(-4) : "" });
        }

        if (body.action === "history") {
          const { data: rows } = await supabaseAdmin
            .from("lead_searches")
            .select("id,created_at,query,results,imported")
            .order("created_at", { ascending: false })
            .limit(15);
          return json({ searches: rows ?? [] });
        }

        if (body.action === "save_key") {
          if (!sale.administrator) {
            return createErrorResponse(403, "Only administrators can do this");
          }
          const value = str(body.key, 200);
          if (!value) return createErrorResponse(400, "Enter the key");
          await setSecret("google_places_key", value);
          return json({ configured: true, hint: value.slice(-4) });
        }

        if (body.action === "search") {
          if (!key) {
            return createErrorResponse(
              400,
              "Google key is not set. Ask an administrator to add it.",
            );
          }
          const query = str(body.query, 200);
          if (!query) return createErrorResponse(400, "Enter what to search");
          const res = await fetch(PLACES_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": key,
              "X-Goog-FieldMask": FIELDS,
            },
            body: JSON.stringify({
              textQuery: query,
              pageSize: 20,
              regionCode: "EG",
              ...(body.page_token
                ? { pageToken: str(body.page_token, 2000) }
                : {}),
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            return createErrorResponse(
              502,
              `Google error: ${data?.error?.message ?? res.status}`,
            );
          }

          const known = await fetchAll((from, to) =>
            supabaseAdmin
              .from("companies")
              .select("name,phone_number,extra_phones")
              .order("id")
              .range(from, to),
          );
          const phones = new Set<string | null>(known.flatMap(companyPhones));
          const names = new Set(
            known.map((c) => String(c.name).trim().toLowerCase()),
          );

          const places = (data.places ?? [])
            .filter((p: any) => p.businessStatus !== "CLOSED_PERMANENTLY")
            .map((p: any) => {
              const phone = toE164(
                p.nationalPhoneNumber,
                p.internationalPhoneNumber,
              );
              const name = p.displayName?.text ?? "";
              return {
                place_id: p.id,
                name,
                address: p.formattedAddress ?? "",
                phone,
                website: p.websiteUri ?? "",
                rating: p.rating ?? null,
                reviews: p.userRatingCount ?? null,
                maps_url: p.googleMapsUri ?? "",
                exists:
                  (!!phone && phones.has(normalizePhone(phone))) ||
                  names.has(name.trim().toLowerCase()),
              };
            });
          // Remember the search itself (never Google's data), once per query, not per page
          let previous = null;
          let searchId = null;
          if (!body.page_token) {
            const { data: last } = await supabaseAdmin
              .from("lead_searches")
              .select("created_at,results,imported")
              .eq("query", query)
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();
            previous = last;
            const { data: saved } = await supabaseAdmin
              .from("lead_searches")
              .insert({ query, results: places.length, sales_id: sale.id })
              .select("id")
              .single();
            searchId = saved?.id ?? null;
          }
          return json({
            places,
            next_page_token: data.nextPageToken ?? null,
            previous,
            search_id: searchId,
          });
        }

        if (body.action === "import") {
          const items: any[] = Array.isArray(body.items)
            ? body.items.slice(0, 100)
            : [];
          const city = str(body.city, 100) || null;
          const segment = str(body.segment, 80);
          const sector = await sectorValue(str(body.sector, 80));
          await ensureLeadSource();
          const tagId = segment ? await ensureTag(segment) : null;

          const known = await fetchAll((from, to) =>
            supabaseAdmin
              .from("companies")
              .select("name,phone_number,extra_phones")
              .order("id")
              .range(from, to),
          );
          const phones = new Set<string | null>(known.flatMap(companyPhones));
          const names = new Set(
            known.map((c) => String(c.name).trim().toLowerCase()),
          );

          let created = 0;
          const ids: number[] = [];
          let skipped = 0;
          for (const item of items) {
            const name = str(item.name, 200);
            const phone = item.phone ? toE164(str(item.phone, 40)) : null;
            if (
              !name ||
              (phone && phones.has(normalizePhone(phone))) ||
              names.has(name.toLowerCase())
            ) {
              skipped++;
              continue;
            }
            const extra = [
              segment,
              item.rating
                ? `Google rating ${item.rating} (${item.reviews ?? 0} reviews)`
                : "",
              str(item.maps_url, 500),
            ]
              .filter(Boolean)
              .join("\n");
            const { data: company, error } = await supabaseAdmin
              .from("companies")
              .insert({
                name,
                phone_number: phone,
                website: str(item.website, 300) || null,
                address: str(item.address, 300) || null,
                city,
                lead_source: SOURCE,
                sector,
                description: extra || null,
                sales_id: sale.id,
                tags: tagId ? [tagId] : [],
                whatsapp_opt_in: false,
              })
              .select("id")
              .single();
            if (error || !company) {
              skipped++;
              continue;
            }
            if (phone) phones.add(normalizePhone(phone));
            names.add(name.toLowerCase());

            created++;
            ids.push(company.id);
          }
          if (body.search_id && created > 0) {
            const { data: row } = await supabaseAdmin
              .from("lead_searches")
              .select("imported")
              .eq("id", Number(body.search_id))
              .maybeSingle();
            if (row) {
              await supabaseAdmin
                .from("lead_searches")
                .update({ imported: row.imported + created })
                .eq("id", Number(body.search_id));
            }
          }
          const cities = city ? await saveCity(city) : null;
          return json({ created, skipped, ids, cities });
        }

        return createErrorResponse(400, "Unknown action");
      }),
    ),
  ),
);
