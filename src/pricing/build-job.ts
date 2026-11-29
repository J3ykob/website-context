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
 * - pages: every page with a passage of the offer's topics (pricing, services, products, FAQ and procedures), as those
 *   passages, in the catalogue's order - when Jev reads the page as the business's own offer and not an article about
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
  const cand = [...byPage].map(([url, cs]) => ({ url, text: cs.map((c) => siteText(c.content)).filter(Boolean).join("\n\n"), core: cs.some((c) => c.catalogId !== "howto") })).filter((p) => p.text);
  const pages: { url: string; text: string }[] = [];
  for (let at = 0; at < cand.length; at += JEV_PAGES) {
    const batch = cand.slice(at, at + JEV_PAGES);
    const a = await jevAsk({ pages: batch.map((p) => `${p.url}\n${p.text.slice(0, JEV_PAGE_CHARS)}`) }, Object.fromEntries(batch.map((_, k) => [`o${k}`, { type: "noul" as const, instructions: `Does \`pages[${k}]\` present the business's own offer - its products or services, a price list, a booking or ordering page, its answers about ordering - rather than an article, guide or post about a topic?` }])), 20000).catch(() => null);
    batch.forEach((p, k) => { if (a ? ((((a as any)[`o${k}`]?.noul) as number) ?? 0) >= 0.5 : p.core) pages.push({ url: p.url, text: p.text }); });
  }
  // The general terms.
  const policies = chunks.filter((c) => c.catalogId === "policies");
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
