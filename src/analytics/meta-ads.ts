/**
 * Meta ad numbers (spend, impressions, link clicks) for the statistics page (/admin/stats), read from the
 * Marketing API's insights of one ad account - per campaign, per day.
 *
 * Env: META_ADS_TOKEN (a token with ads_read on the account - a system user's token does not expire),
 *      META_AD_ACCOUNT_ID (digits, with or without "act_"). Unset = the page says how to set it up.
 *      META_API_VERSION (default v27.0): Meta refuses ad calls without a current version
 *      ("(#2635) You are calling a deprecated version of the Ads API", seen 2026-11-29 on an unversioned call).
 * Days are the ad account's own days (its time zone in Meta - Europe/Warsaw for ours).
 */

export interface MetaAds {
  configured: boolean; error?: string; currency: string;
  totals: { spend: number; impressions: number; clicks: number };
  daily: { day: string; spend: number; impressions: number; clicks: number }[];
  campaigns: { name: string; spend: number; impressions: number; clicks: number }[];
}
interface InsightRow { campaign_name?: string; spend?: string; impressions?: string; inline_link_clicks?: string; account_currency?: string; date_start?: string }

const empty = (configured: boolean, error?: string): MetaAds => ({ configured, ...(error ? { error } : {}), currency: "", totals: { spend: 0, impressions: 0, clicks: 0 }, daily: [], campaigns: [] });
const cents = (n: number) => Math.round(n * 100) / 100;

/** Pure: the insight rows (one per campaign per day) as daily and per-campaign sums. */
export function sumInsights(rows: InsightRow[]): MetaAds {
  const out = empty(true), days = new Map<string, MetaAds["daily"][number]>(), camps = new Map<string, MetaAds["campaigns"][number]>();
  for (const r of rows) {
    const spend = Number(r.spend) || 0, impressions = Number(r.impressions) || 0, clicks = Number(r.inline_link_clicks) || 0;
    const day = String(r.date_start || ""), name = String(r.campaign_name || "");
    if (r.account_currency) out.currency = r.account_currency;
    const d = days.get(day) || { day, spend: 0, impressions: 0, clicks: 0 };
    d.spend += spend; d.impressions += impressions; d.clicks += clicks; days.set(day, d);
    const c = camps.get(name) || { name, spend: 0, impressions: 0, clicks: 0 };
    c.spend += spend; c.impressions += impressions; c.clicks += clicks; camps.set(name, c);
    out.totals.spend += spend; out.totals.impressions += impressions; out.totals.clicks += clicks;
  }
  out.totals.spend = cents(out.totals.spend);
  out.daily = [...days.values()].map((d) => ({ ...d, spend: cents(d.spend) })).sort((a, b) => a.day.localeCompare(b.day));
  out.campaigns = [...camps.values()].map((c) => ({ ...c, spend: cents(c.spend) })).sort((a, b) => b.spend - a.spend);
  return out;
}

const cache = new Map<string, { at: number; data: MetaAds }>();
const CACHE_MS = 10 * 60_000; // Meta's own numbers lag by minutes; one read per range per 10 min keeps us far from its rate limits

/** Ad numbers for the days from..to (YYYY-MM-DD, inclusive). Never throws: a failure comes back as `error`. */
export async function metaAds(from: string, to: string, e: Record<string, string | undefined> = process.env, fetchFn: typeof fetch = fetch): Promise<MetaAds> {
  const token = (e.META_ADS_TOKEN || "").trim(), account = (e.META_AD_ACCOUNT_ID || "").trim().replace(/^act_/, "");
  if (!token || !account) return empty(false);
  const key = `${account}|${from}|${to}`, hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  try {
    const rows: InsightRow[] = [];
    const q = new URLSearchParams({
      level: "campaign", time_increment: "1", time_range: JSON.stringify({ since: from, until: to }),
      fields: "campaign_name,spend,impressions,inline_link_clicks,account_currency", limit: "500",
    });
    let url: string | null = `https://graph.facebook.com/${(e.META_API_VERSION || "v27.0").trim()}/act_${account}/insights?${q}`;
    for (let page = 0; url && page < 20; page++) {
      // The token goes in a header, never in the URL (URLs end up in logs).
      const resp: Response = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      const body: any = await resp.json().catch(() => ({}));
      if (!resp.ok || body.error) throw new Error(String(body.error?.message || `HTTP ${resp.status}`));
      rows.push(...(body.data || []));
      url = body.paging?.next || null;
    }
    const data = sumInsights(rows);
    cache.set(key, { at: Date.now(), data });
    return data;
  } catch (err: any) {
    return empty(true, String(err?.message || err).slice(0, 200));
  }
}
