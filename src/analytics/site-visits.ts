/**
 * Site traffic log (D1 table site_visits) and the numbers of the admin statistics page (/admin/stats).
 *
 * One row per event:
 *   - "page":   a whisp.so marketing page was served (/, /claim, /build), with where the visitor came from
 *               (ad click ids and utm_* parameters of the landing URL, else the referring site);
 *   - "demo":   a live demo page was served;
 *   - "signup": a demo was created from one of those pages.
 *
 * No IP address is stored. A visitor is a hash of (day, IP, browser) with a secret salt: it links the
 * events of one browser within one day (ad click -> demo created) and cannot be followed across days.
 * Rows are removed with the chat messages (src/security/retention.ts).
 */
import { createHash } from "crypto";
import { d1Query } from "../storage/conversation-store.js";

export type VisitKind = "page" | "demo" | "signup";
export type Source = "meta" | "google" | "campaign" | "referral" | "direct" | "tiktok";
export const SOURCES: Source[] = ["meta", "google", "campaign", "referral", "direct", "tiktok"];

/** The calendar day in Poland (YYYY-MM-DD) - the day the owner reads the numbers by. */
export function warsawDay(d: Date | string = new Date()): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw" }).format(typeof d === "string" ? new Date(d) : d);
}

const AD_HOSTS: Record<string, Source> = { facebook: "meta", fb: "meta", instagram: "meta", ig: "meta", meta: "meta", google: "google", adwords: "google", youtube: "google", tiktok: "tiktok" };

/**
 * Where a visit came from, read from the landing URL's parameters and the referring host:
 * an ad click id or a utm_source naming the platform -> that platform; another utm_source -> "campaign";
 * a referring site that is not ours -> "referral"; else "direct".
 */
export function classifySource(q: Record<string, unknown>, refHost: string, ownHost: string): { source: Source; campaign: string } {
  const p = (k: string) => (typeof q[k] === "string" ? (q[k] as string).trim().slice(0, 80) : "");
  const utm = p("utm_source").toLowerCase();
  const campaign = p("utm_campaign");
  if (p("fbclid")) return { source: "meta", campaign };
  if (p("gclid") || p("gbraid") || p("wbraid")) return { source: "google", campaign };
  if (p("ttclid")) return { source: "tiktok", campaign };
  if (utm) return { source: AD_HOSTS[utm] || "campaign", campaign: campaign || utm };
  const ref = refHost.toLowerCase().replace(/^www\./, ""), own = ownHost.toLowerCase().replace(/^www\./, "");
  if (ref && ref !== own && !ref.endsWith(".onrender.com")) return { source: "referral", campaign: ref };
  return { source: "direct", campaign: "" };
}

const BOT_UA = /bot|crawl|spider|slurp|headless|facebookexternalhit|preview|monitor|uptime|curl|wget|python|node-fetch|axios|go-http|lighthouse|pingdom/i;
/** A crawler, link previewer or script by its own user-agent (an empty one counts). */
export const isBotUa = (ua: string): boolean => !ua || BOT_UA.test(ua);

export function visitorId(salt: string, day: string, ip: string, ua: string): string {
  return createHash("sha256").update(`${salt}|${day}|${ip}|${ua}`).digest("hex").slice(0, 16);
}

let ready: Promise<void> | null = null;
function ensureSchema(): Promise<void> {
  return (ready ||= (async () => {
    await d1Query(`CREATE TABLE IF NOT EXISTS site_visits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL,
      tenant_id TEXT, source TEXT NOT NULL, campaign TEXT, visitor TEXT NOT NULL, internal INTEGER NOT NULL DEFAULT 0, bot INTEGER NOT NULL DEFAULT 0)`);
    await d1Query("CREATE INDEX IF NOT EXISTS idx_site_visits_day ON site_visits(day)");
  })().catch((e) => { ready = null; throw e; }));
}

export interface VisitInput {
  kind: VisitKind; path: string; tenantId?: string;
  query: Record<string, unknown>; referer: string; host: string; ip: string; ua: string; internal: boolean; salt: string;
}

/** Store one event. Never throws: statistics must not break a page. */
export async function recordVisit(v: VisitInput): Promise<void> {
  try {
    await ensureSchema();
    const now = new Date(), day = warsawDay(now);
    let refHost = "";
    try { refHost = v.referer ? new URL(v.referer).hostname : ""; } catch { /* not a URL */ }
    const { source, campaign } = classifySource(v.query, refHost, v.host);
    await d1Query(
      "INSERT INTO site_visits (ts, day, kind, path, tenant_id, source, campaign, visitor, internal, bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [now.toISOString(), day, v.kind, v.path.slice(0, 120), v.tenantId || null, source, campaign || null, visitorId(v.salt, day, v.ip, v.ua), v.internal ? 1 : 0, isBotUa(v.ua) ? 1 : 0],
    );
  } catch (e: any) {
    console.error(`[site-visits] not recorded: ${String(e?.message || e).slice(0, 120)}`);
  }
}

export async function removeVisitsBefore(cutoffIso: string): Promise<void> {
  await ensureSchema();
  await d1Query("DELETE FROM site_visits WHERE ts < ?", [cutoffIso]);
}

// ─── The statistics page ─────────────────────────────────────────────────────

interface VisitRow { day: string; kind: VisitKind; path: string; tenant_id: string | null; source: Source; campaign: string | null; visitor: string; internal: number; bot: number }
export interface TenantLite { id: string; domain: string; email: string; status: string; chunksCount: number; createdAt: string }
interface SessionRow { tenant_id: string; domain: string | null; session_id: string; started_at: string; user_messages: number }

function dayList(days: number, today: string): string[] {
  const out: string[] = [], d = new Date(`${today}T12:00:00Z`);
  for (let i = days - 1; i >= 0; i--) out.push(new Date(d.getTime() - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}
const tally = <K extends string>(keys: K[]): Record<K, number> => Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;

/** Pure: the page's numbers from the raw rows (tested in tests/site-visits.test.ts). */
export function buildStats(input: { days: number; today: string; includeInternal: boolean; visits: VisitRow[]; sessions: SessionRow[]; tenants: TenantLite[] }) {
  const { days, today, includeInternal } = input;
  const list = dayList(days, today), inRange = new Set(list);
  const rows = input.visits.filter((r) => inRange.has(r.day) && !r.bot && (includeInternal || !r.internal));

  // A visitor's source for a day = the source of their first page visit that day (rows arrive oldest first).
  const firstSource = new Map<string, Source>();
  for (const r of rows) if (r.kind === "page" && !firstSource.has(`${r.day}|${r.visitor}`)) firstSource.set(`${r.day}|${r.visitor}`, r.source);

  const daily = new Map(list.map((d) => [d, { day: d, visits: tally(SOURCES), visitors: 0, demoVisits: 0, signups: 0, demosCreated: 0, conversations: 0, userMessages: 0 }]));
  const seen = { visitors: new Set<string>(), bySource: new Map<Source, Set<string>>(SOURCES.map((s) => [s, new Set<string>()])), demoViewers: new Map<Source, Set<string>>(SOURCES.map((s) => [s, new Set<string>()])), signups: tally(SOURCES) };
  const visitsBySource = tally(SOURCES);
  const campaigns = new Map<string, { source: Source; campaign: string; visits: number; visitors: Set<string>; signups: number }>();
  const pages = new Map<string, { path: string; visits: number; visitors: Set<string> }>();
  const demos = new Map<string, { tenantId: string; visits: number; visitors: Set<string> }>();
  const campaignOf = new Map<string, string>();
  let unattributedSignups = 0;

  for (const r of rows) {
    const d = daily.get(r.day)!, vk = `${r.day}|${r.visitor}`;
    if (r.kind === "page") {
      d.visits[r.source]++; visitsBySource[r.source]++;
      if (!seen.visitors.has(vk)) { seen.visitors.add(vk); d.visitors++; }
      seen.bySource.get(firstSource.get(vk)!)!.add(vk);
      const pg = pages.get(r.path) || { path: r.path, visits: 0, visitors: new Set<string>() };
      pg.visits++; pg.visitors.add(vk); pages.set(r.path, pg);
      if (r.source !== "direct") {
        const ck = `${r.source}|${r.campaign || ""}`;
        const c = campaigns.get(ck) || { source: r.source, campaign: r.campaign || "", visits: 0, visitors: new Set<string>(), signups: 0 };
        c.visits++; c.visitors.add(vk); campaigns.set(ck, c);
        if (!campaignOf.has(vk)) campaignOf.set(vk, ck);
      }
    } else if (r.kind === "demo") {
      d.demoVisits++;
      const t = r.tenant_id || r.path;
      const dm = demos.get(t) || { tenantId: t, visits: 0, visitors: new Set<string>() };
      dm.visits++; dm.visitors.add(vk); demos.set(t, dm);
      const s = firstSource.get(vk);
      if (s) seen.demoViewers.get(s)!.add(vk);
    } else {
      d.signups++;
      const s = firstSource.get(vk);
      if (s) seen.signups[s]++; else unattributedSignups++;
      const c = campaigns.get(campaignOf.get(vk) || "");
      if (c) c.signups++;
    }
  }

  const tenants = input.tenants.filter((t) => t.createdAt && inRange.has(warsawDay(t.createdAt)));
  for (const t of tenants) daily.get(warsawDay(t.createdAt))!.demosCreated++;
  const creators = new Map<string, number>();
  for (const t of tenants) creators.set(t.email, (creators.get(t.email) || 0) + 1);

  const sessions = input.sessions.filter((s) => inRange.has(warsawDay(s.started_at)));
  const chatTenants = new Map<string, { tenantId: string; domain: string; conversations: number; userMessages: number }>();
  for (const s of sessions) {
    const d = daily.get(warsawDay(s.started_at))!;
    d.conversations++; d.userMessages += Number(s.user_messages) || 0;
    const c = chatTenants.get(s.tenant_id) || { tenantId: s.tenant_id, domain: s.domain || s.tenant_id, conversations: 0, userMessages: 0 };
    c.conversations++; c.userMessages += Number(s.user_messages) || 0; chatTenants.set(s.tenant_id, c);
  }

  const statusTotals: Record<string, number> = {};
  for (const t of input.tenants) statusTotals[t.status] = (statusTotals[t.status] || 0) + 1;
  const sum = (f: (d: ReturnType<typeof daily.get> & {}) => number) => [...daily.values()].reduce((a, d) => a + f(d), 0);
  const top = <T>(m: Iterable<T>, by: (x: T) => number, n: number) => [...m].sort((a, b) => by(b) - by(a)).slice(0, n);

  return {
    days, from: list[0], to: today, includeInternal,
    totals: {
      pageVisits: sum((d) => SOURCES.reduce((a, s) => a + d.visits[s], 0)), visitors: seen.visitors.size,
      adVisits: visitsBySource.meta + visitsBySource.google + visitsBySource.tiktok + visitsBySource.campaign,
      demoVisits: sum((d) => d.demoVisits), signups: sum((d) => d.signups), demosCreated: tenants.length,
      conversations: sessions.length, userMessages: sum((d) => d.userMessages),
      oneMessageConversations: sessions.filter((s) => Number(s.user_messages) <= 1).length,
    },
    daily: [...daily.values()],
    sources: SOURCES.map((s) => ({ source: s, visits: visitsBySource[s], visitors: seen.bySource.get(s)!.size, demoViewers: seen.demoViewers.get(s)!.size, signups: seen.signups[s] })),
    unattributedSignups,
    campaigns: top(campaigns.values(), (c) => c.visits, 15).map((c) => ({ source: c.source, campaign: c.campaign, visits: c.visits, visitors: c.visitors.size, signups: c.signups })),
    pages: top(pages.values(), (p) => p.visits, 10).map((p) => ({ path: p.path, visits: p.visits, visitors: p.visitors.size })),
    topDemos: top(demos.values(), (d) => d.visits, 10).map((d) => ({ tenantId: d.tenantId, visits: d.visits, visitors: d.visitors.size })),
    demos: {
      statusTotals, totalRegistered: input.tenants.length,
      creators: top(creators, ([, n]) => n, 10).map(([email, count]) => ({ email, count })),
      recent: top(tenants, (t) => Date.parse(t.createdAt), 30).map((t) => ({ id: t.id, domain: t.domain, email: t.email, status: t.status, chunks: t.chunksCount || 0, createdAt: t.createdAt })),
    },
    chat: { tenants: top(chatTenants.values(), (c) => c.conversations, 10) },
  };
}

/** The statistics page's numbers for the last `days` days (Polish calendar days, today included). */
export async function siteStats(days: number, includeInternal: boolean, tenants: TenantLite[]) {
  await ensureSchema();
  const today = warsawDay(), from = dayList(days, today)[0];
  // One day before the first Polish day in UTC terms, so a session that started just after local midnight is in.
  const fromIso = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString();
  const [visits, sessions, first] = await Promise.all([
    d1Query("SELECT day, kind, path, tenant_id, source, campaign, visitor, internal, bot FROM site_visits WHERE day >= ? ORDER BY id ASC LIMIT 50000", [from]),
    d1Query(`SELECT tenant_id, MAX(domain) AS domain, session_id, MIN(created_at) AS started_at, SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS user_messages
             FROM chat_messages WHERE created_at >= ? GROUP BY tenant_id, session_id ORDER BY started_at ASC LIMIT 20000`, [fromIso]),
    d1Query("SELECT MIN(ts) AS ts FROM site_visits"),
  ]);
  return { ...buildStats({ days, today, includeInternal, visits: visits as VisitRow[], sessions: sessions as SessionRow[], tenants }), trackingSince: first[0]?.ts || null, generatedAt: new Date().toISOString() };
}
