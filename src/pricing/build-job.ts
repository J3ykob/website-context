/**
 * Builds and stores a business's quoting model (model.ts) from its knowledge catalogue (pricingSource). Skipped when
 * the stored model was built from the same knowledge (hash).
 */
import { buildBusiness, loadPricing, savePricing, type PricingBusiness } from "./model.js";

const running = new Set<string>();

// The topics of the knowledge catalogue a quoting model is built from (model.ts SOURCE_TOPICS): the offer's and
// the general terms.
const OFFER_TOPICS = new Set(["pricing", "services", "products", "howto"]);
const same = (u: string) => u.replace(/\/+$/, "");
// Candidate pages read by Jev at once (JEV_PAGE_CHARS of each); the general terms a model gets in every part.
const JEV_PAGES = 40, JEV_PAGE_CHARS = 1500, TERMS_MAX_CHARS = 12000;

// The site's other-language versions are no source of their own: a translated page repeats the offer, and often an old
// one. dworekstaropolski_com's model had seven "double room" items (120-240 zł) and four breakfasts (20-45 zł): its
// /en/, /de/ and /ru/ pages carry a 2016 price list, and the reader of a price question took another subset of them
// each time (10 different readings of one message in 10, 2026-12-04). A language version is told by the address alone
// - a first path segment or host label that is a language code (the convention of WPML, Polylang and the like) - and
// only the main version is kept (ownLanguage). Not seen this way: a version under ?lang= or another domain.
const LANG_CODES = new Set(["pl", "en", "de", "ru", "uk", "ua", "fr", "es", "it", "cs", "cz", "sk", "lt", "nl", "sv", "no", "da", "fi", "pt", "hu", "ro", "bg", "hr", "tr", "zh", "ja", "by", "be"]);
/** The language version an address belongs to: its code, or "" for the site's unmarked pages. */
export function langOf(url: string): string {
  try {
    const u = new URL(url);
    const seg = decodeURIComponent(u.pathname.split("/")[1] || "").toLowerCase().split(/[-_]/)[0];
    if (LANG_CODES.has(seg)) return seg;
    const label = u.hostname.toLowerCase().split(".")[0];
    return u.hostname.split(".").length > 2 && LANG_CODES.has(label) ? label : "";
  } catch { return ""; }
}
// The main version is the unmarked pages when they hold at least OWN_LANGUAGE_MIN of the text; with less, nothing is
// left out (kwiaciarniamilosc_pl: 33 unmarked pages beside 319 /en/ and 323 /uk/ product pages - which of them is the
// main one the addresses do not say). A site with every page marked keeps the version with the most text.
const OWN_LANGUAGE_MIN = 0.3;
/** The pages of the site's main version only (see OWN_LANGUAGE_MIN). */
export function ownLanguage<T extends { url: string; text: string }>(pages: T[]): T[] {
  const size = new Map<string, number>();
  for (const p of pages) size.set(langOf(p.url), (size.get(langOf(p.url)) || 0) + p.text.length);
  if (size.size < 2) return pages;
  const all = [...size.values()].reduce((a, b) => a + b, 0);
  if (size.has("") && size.get("")! < OWN_LANGUAGE_MIN * all) return pages;
  const main = size.has("") ? "" : [...size].sort((a, b) => b[1] - a[1])[0][0];
  return pages.filter((p) => langOf(p.url) === main);
}

export interface PricingSource { pages: { url: string; text: string }[]; terms: { url: string; text: string }[]; hash: string }

/**
 * What a business's quoting model is built from: the SAME text the chat answers from - the knowledge catalogue.
 *
 * Until 2026-11-26 it was the "offer pages" a step of its own kept at the scrape (offer-pages.json), a second and
 * poorer reading of the site: it dropped a price's unit ("cena za kg tortu" - sweet_home_pl), had no terms page (the
 * delivery fee), and left price lists out (aniatkaczyk_pl's bridal packages, angelikasolecka_pl's booking page) -
 * each patched on its own, while the chat read all of it from the catalogue. Across 22 businesses the catalogue has
 * as many amounts or more for 18 (Angelika 202 vs 110, Rentbud 625 vs 474) and 1-11 fewer for 4.
 *
 * - pages: every page with a passage of the offer's topics (pricing, services, products, FAQ and procedures), whole
 *   (all its passages, see below), in the catalogue's order - when Jev reads the page as the business's own offer and not an article about
 *   a topic (the site map's "post" does not decide: 41 of dworekstaropolski_com's 42 offer pages are posts in it).
 *   Jev not answering for a batch: its pages that have a pricing, services or products passage.
 * - terms: the passages of the "policies" topic that Jev reads as conditions of every order (delivery, payment,
 *   deposits, discounts, minimums, deadlines), best first, up to TERMS_MAX_CHARS - they go into every part
 *   (www_romax_waw_pl: 43,000 characters of "about us", terms and cookie notice were chosen without the limit).
 * - hash: of the catalogue's passages of those topics (model.ts knowledgeHash) - what loadCurrentPricing compares.
 */
export async function pricingSource(tenantId: string, model: string): Promise<PricingSource | null> {
  const { downloadFromR2 } = await import("../storage/r2.js");
  const cat: { chunks?: { catalogId: string; content: string; url?: string }[] } | null = await downloadFromR2(`tenants/${tenantId}/knowledge-catalog.json`).then((b) => (b ? JSON.parse(b.toString("utf-8")) : null)).catch(() => null);
  if (!cat?.chunks?.length) return null;
  const { jevAsk } = await import("../llm/jev.js");
  const { siteText } = await import("../llm/packs.js");
  const chunks = cat.chunks.filter((c) => c.url);
  // The offer's pages.
  const byPage = new Map<string, typeof chunks>();
  for (const c of chunks) if (OFFER_TOPICS.has(c.catalogId)) byPage.set(same(c.url!), [...(byPage.get(same(c.url!)) || []), c]);
  // A page taken is taken whole, with its passages of every other topic: a passage's topic label can be wrong, and the
  // passage was then lost to the build (pelnyparkiet_pl: the FAQ's "zadatek to 800 zł" and "do 50 km od centrum Warszawy"
  // were labelled reviews - the program quoted the deposit "on request" and travel as included at 90 km, 2026-12-06).
  // On 12 businesses the pages grow by 2-30% (pelnyparkiet_pl x2, its FAQ; zajacfoto_com +53%).
  const whole = new Map<string, string>();
  for (const c of chunks) { const t = siteText(c.content); if (t) whole.set(same(c.url!), `${whole.has(same(c.url!)) ? `${whole.get(same(c.url!))}\n\n` : ""}${t}`); }
  const cand = ownLanguage([...byPage].map(([url, cs]) => ({ url, text: cs.map((c) => siteText(c.content)).filter(Boolean).join("\n\n"), core: cs.some((c) => c.catalogId !== "howto") })).filter((p) => p.text));
  const pages: { url: string; text: string }[] = [];
  for (let at = 0; at < cand.length; at += JEV_PAGES) {
    const batch = cand.slice(at, at + JEV_PAGES);
    const a = await jevAsk({ pages: batch.map((p) => `${p.url}\n${p.text.slice(0, JEV_PAGE_CHARS)}`) }, Object.fromEntries(batch.map((_, k) => [`o${k}`, { type: "noul" as const, instructions: `Does \`pages[${k}]\` present the business's own offer - its products or services, a price list, a booking or ordering page, its answers about ordering - rather than an article, guide or post about a topic?` }])), 20000).catch(() => null);
    batch.forEach((p, k) => { if (a ? ((((a as any)[`o${k}`]?.noul) as number) ?? 0) >= 0.5 : p.core) pages.push({ url: p.url, text: whole.get(p.url) || p.text }); });
  }
  // The general terms.
  // The terms of the versions left out are left out with them.
  const versions = new Set(cand.map((p) => langOf(p.url)));
  // Also the offer passages of the pages NOT taken above (articles, posts): a business states a condition of every
  // order there too. kamilkozielewicz_pl's "travel is in the price up to about 40 km" is only in two blog posts, so
  // its program had travel "on request" for a wedding 35 km away (2026-12-07).
  const taken = new Set(pages.map((p) => p.url));
  const policies = chunks.filter((c) => (c.catalogId === "policies" || (OFFER_TOPICS.has(c.catalogId) && !taken.has(same(c.url!)))) && (!versions.size || versions.has(langOf(c.url!))));
  const picked: { url: string; text: string; p: number }[] = [];
  for (let at = 0; at < policies.length; at += JEV_PAGES) {
    const batch = policies.slice(at, at + JEV_PAGES);
    const a = await jevAsk({ passages: batch.map((c) => siteText(c.content).slice(0, 8000)) }, Object.fromEntries(batch.map((_, k) => [`t${k}`, { type: "noul" as const, instructions: `Does \`passages[${k}]\` state conditions that apply to every order from the business and bear on what the customer pays or how they order: delivery or travel charges, payment, deposits, discounts, minimums, order deadlines?` }])), 20000).catch(() => null);
    batch.forEach((c, k) => { const p = (((a as any)?.[`t${k}`]?.noul) as number) ?? 0; if (p >= 0.5) picked.push({ url: same(c.url!), text: siteText(c.content), p }); });
  }
  const terms = new Map<string, string[]>();
  let left = TERMS_MAX_CHARS;
  for (const t of [...picked].sort((x, y) => y.p - x.p)) { if (t.text.length > left) continue; left -= t.text.length; terms.set(t.url, [...(terms.get(t.url) || []), t.text]); }
  const { knowledgeHash } = await import("./model.js");
  return { pages, terms: [...terms].map(([url, texts]) => ({ url, text: texts.join("\n\n") })), hash: knowledgeHash(model, cat.chunks) };
}

export async function buildPricingFor(tenantId: string, opts: { force?: boolean } = {}): Promise<PricingBusiness | { skipped: string }> {
  if (running.has(tenantId)) return { skipped: "already building" };
  running.add(tenantId);
  try {
    const model = process.env.PRICING_MODEL || "anthropic/claude-opus-5.5";
    const src = await pricingSource(tenantId, model);
    if (!src?.pages.length) return { skipped: "no offer pages in the business's knowledge - re-scrape it first" };
    const prev = await loadPricing(tenantId);
    if (!opts.force && prev?.from === "knowledge" && prev.hash === src.hash) return { skipped: "the knowledge is unchanged since the last build" };
    const { loadOffer } = await import("../offer/store.js");
    const { getTenant } = await import("../multi-tenant/d1-registry.js");
    const t = getTenant(tenantId);
    const offer = (await loadOffer(tenantId).catch(() => null))?.items || [];
    const pb = await buildBusiness(tenantId, t?.brandName || t?.domain || tenantId, src.pages, offer.map((i) => i.name), model, undefined, src.terms, { hash: src.hash, from: "knowledge" });
    if (pb.parts.length) await savePricing(pb);
    return pb;
  } finally {
    running.delete(tenantId);
  }
}
