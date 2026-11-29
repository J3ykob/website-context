import { describe, it, expect } from "vitest";
import { metaAds, sumInsights } from "../src/analytics/meta-ads.js";

const rows = [
  { campaign_name: "leady", spend: "10.10", impressions: "1000", inline_link_clicks: "20", account_currency: "PLN", date_start: "2026-11-28" },
  { campaign_name: "leady", spend: "5.25", impressions: "400", inline_link_clicks: "7", account_currency: "PLN", date_start: "2026-11-29" },
  { campaign_name: "retarget", spend: "2", impressions: "90", account_currency: "PLN", date_start: "2026-11-29" }, // no link clicks that day
];

describe("meta ads", () => {
  it("sums the insight rows per day and per campaign", () => {
    const s = sumInsights(rows);
    expect(s.totals).toEqual({ spend: 17.35, impressions: 1490, clicks: 27 });
    expect(s.currency).toBe("PLN");
    expect(s.daily).toEqual([{ day: "2026-11-28", spend: 10.1, impressions: 1000, clicks: 20 }, { day: "2026-11-29", spend: 7.25, impressions: 490, clicks: 7 }]);
    expect(s.campaigns.map((c) => [c.name, c.spend, c.clicks])).toEqual([["leady", 15.35, 27], ["retarget", 2, 0]]);
  });

  it("is off without a token, follows pages, keeps the token out of the URL, reports Meta's error", async () => {
    expect((await metaAds("2026-11-01", "2026-11-29", {})).configured).toBe(false);
    const seen: { url: string; auth: string }[] = [];
    const pages = [{ data: rows.slice(0, 2), paging: { next: "https://graph.facebook.com/next-page" } }, { data: rows.slice(2) }];
    const ok = (async (url: any, init: any) => { seen.push({ url: String(url), auth: init.headers.Authorization }); return new Response(JSON.stringify(pages[seen.length - 1])); }) as typeof fetch;
    const s = await metaAds("2026-11-28", "2026-11-29", { META_ADS_TOKEN: "tok", META_AD_ACCOUNT_ID: "act_123" }, ok);
    expect(s.totals.spend).toBe(17.35);
    expect(seen.map((x) => x.auth)).toEqual(["Bearer tok", "Bearer tok"]);
    expect(seen[0].url).toContain("graph.facebook.com/v27.0/act_123/insights?");
    expect(seen[0].url).not.toContain("tok");
    const bad = (async () => new Response(JSON.stringify({ error: { message: "Error validating access token" } }), { status: 400 })) as typeof fetch;
    const f = await metaAds("2026-10-01", "2026-10-02", { META_ADS_TOKEN: "tok", META_AD_ACCOUNT_ID: "123" }, bad);
    expect(f).toMatchObject({ configured: true, error: "Error validating access token", totals: { spend: 0 } });
  });
});
