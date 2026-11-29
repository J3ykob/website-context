import { describe, it, expect } from "vitest";
import { classifySource, isBotUa, visitorId, warsawDay, buildStats } from "../src/analytics/site-visits.js";

describe("site visits", () => {
  it("reads the source from the landing URL, then from the referring site", () => {
    expect(classifySource({ fbclid: "abc", utm_campaign: "spring" }, "l.facebook.com", "whisp.so")).toEqual({ source: "meta", campaign: "spring" });
    expect(classifySource({ gclid: "x" }, "", "whisp.so").source).toBe("google");
    expect(classifySource({ ttclid: "x", utm_campaign: "tt1" }, "", "whisp.so")).toEqual({ source: "tiktok", campaign: "tt1" });
    expect(classifySource({ utm_source: "tiktok" }, "", "whisp.so").source).toBe("tiktok");
    expect(classifySource({ utm_source: "Instagram" }, "", "whisp.so")).toEqual({ source: "meta", campaign: "instagram" });
    expect(classifySource({ utm_source: "newsletter", utm_campaign: "nov" }, "", "whisp.so")).toEqual({ source: "campaign", campaign: "nov" });
    expect(classifySource({}, "www.wykop.pl", "whisp.so")).toEqual({ source: "referral", campaign: "wykop.pl" });
    expect(classifySource({}, "www.whisp.so", "whisp.so").source).toBe("direct");
    expect(classifySource({ fbclid: ["a", "b"] }, "", "whisp.so").source).toBe("direct"); // not a plain value
  });

  it("flags scripts and crawlers, links a browser within a day only", () => {
    expect(isBotUa("")).toBe(true);
    expect(isBotUa("facebookexternalhit/1.1")).toBe(true);
    expect(isBotUa("Mozilla/5.0 (Macintosh) Chrome/130 Safari/537.36")).toBe(false);
    expect(visitorId("s", "2026-11-29", "1.2.3.4", "ua")).toBe(visitorId("s", "2026-11-29", "1.2.3.4", "ua"));
    expect(visitorId("s", "2026-11-29", "1.2.3.4", "ua")).not.toBe(visitorId("s", "2026-11-30", "1.2.3.4", "ua"));
    expect(warsawDay("2026-11-28T23:30:00Z")).toBe("2026-11-29"); // already the next day in Poland
  });

  it("builds the page's numbers: sources, the path to a demo, own traffic and bots left out", () => {
    const v = (day: string, kind: any, visitor: string, o: any = {}) => ({ day, kind, path: o.path || (kind === "demo" ? "/demo/a_pl" : "/"), tenant_id: o.tenant || null, source: o.source || "direct", campaign: o.campaign || null, visitor, internal: o.internal || 0, bot: o.bot || 0 });
    const s = buildStats({
      days: 3, today: "2026-11-29", includeInternal: false,
      visits: [
        v("2026-11-28", "page", "ad1", { source: "meta", campaign: "spring" }),
        v("2026-11-28", "page", "ad1", { path: "/claim" }),          // same visitor, later page: still a Meta visitor
        v("2026-11-28", "signup", "ad1", { tenant: "a_pl" }),
        v("2026-11-28", "demo", "ad1", { tenant: "a_pl" }),
        v("2026-11-29", "page", "d1"),
        v("2026-11-29", "page", "me", { internal: 1 }),
        v("2026-11-29", "page", "crawler", { bot: 1 }),
        v("2026-11-20", "page", "old"),                               // outside the range
      ],
      sessions: [
        { tenant_id: "a_pl", domain: "a.pl", session_id: "s1", started_at: "2026-11-29T10:00:00Z", user_messages: 3 },
        { tenant_id: "a_pl", domain: "a.pl", session_id: "s2", started_at: "2026-11-28T23:30:00Z", user_messages: 1 }, // 29th in Poland
      ],
      tenants: [
        { id: "a_pl", domain: "a.pl", email: "x@y.pl", status: "active", chunksCount: 10, createdAt: "2026-11-28T09:00:00Z" },
        { id: "b_pl", domain: "b.pl", email: "x@y.pl", status: "broken", chunksCount: 0, createdAt: "2026-06-01T09:00:00Z" },
      ],
    });
    expect(s.totals).toMatchObject({ pageVisits: 3, visitors: 2, adVisits: 1, demoVisits: 1, signups: 1, demosCreated: 1, conversations: 2, userMessages: 4, oneMessageConversations: 1 });
    expect(s.sources.find((x) => x.source === "meta")).toEqual({ source: "meta", visits: 1, visitors: 1, demoViewers: 1, signups: 1 });
    expect(s.sources.find((x) => x.source === "direct")).toMatchObject({ visits: 2, visitors: 1, signups: 0 });
    expect(s.campaigns).toEqual([{ source: "meta", campaign: "spring", visits: 1, visitors: 1, signups: 1 }]);
    expect(s.daily.map((d) => d.day)).toEqual(["2026-11-27", "2026-11-28", "2026-11-29"]);
    expect(s.daily[2]).toMatchObject({ conversations: 2, visitors: 1 });
    expect(s.demos.statusTotals).toEqual({ active: 1, broken: 1 });
    expect(s.demos.recent.map((t) => t.id)).toEqual(["a_pl"]);
    const own = buildStats({ days: 3, today: "2026-11-29", includeInternal: true, visits: [v("2026-11-29", "page", "me", { internal: 1 })], sessions: [], tenants: [] });
    expect(own.totals.pageVisits).toBe(1);
  });
});
