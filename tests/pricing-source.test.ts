import { describe, it, expect, vi } from "vitest";

const files = new Map<string, string>();
vi.mock("../src/storage/r2.js", () => ({
  downloadFromR2: async (key: string) => (files.has(key) ? Buffer.from(files.get(key)!) : null),
  uploadToR2: async (key: string, body: string) => { files.set(key, body); return true; },
}));
// Jev: a page under /blog/ is an article; a passage about cookies is no condition of an order; `down` = no answer.
const jev = { down: false };
vi.mock("../src/llm/jev.js", () => ({
  jevAsk: async (state: { pages?: string[]; passages?: string[] }) => jev.down ? null
    : state.pages ? Object.fromEntries(state.pages.map((p, k) => [`o${k}`, { noul: p.includes("/blog/") ? 0.1 : 0.9 }]))
    : Object.fromEntries(state.passages!.map((p, k) => [`t${k}`, { noul: /cookie/i.test(p) ? 0.05 : /dostaw/i.test(p) ? 0.95 : 0.7 }])),
}));

const chunk = (catalogId: string, url: string, content: string) => ({ id: content.slice(0, 12), catalogId, url, content, title: "", type: "content" });
const catalogue = (extra: ReturnType<typeof chunk>[] = []) => ({ catalogs: [], chunks: [
  chunk("pricing", "https://x.pl/slub/", "Summary. Keywords: cena, price.\n\nPakiet Komfort 3000 zł"),
  chunk("services", "https://x.pl/slub/", "Makijaż ślubny w studiu lub z dojazdem"),
  chunk("reviews", "https://x.pl/slub/", "Polecam!"),
  chunk("howto", "https://x.pl/faq", "Jak zamówić? Dojazd 100 zł."),
  chunk("pricing", "https://x.pl/blog/pedzle", "Pędzel 80 zł"),
  chunk("people", "https://x.pl/o-mnie", "Maluję od 10 lat"),
  chunk("policies", "https://x.pl/regulamin", "Koszt dostawy wynosi 19,5 zł."),
  chunk("policies", "https://x.pl/regulamin", "Zadatek 30% przy rezerwacji."),
  chunk("policies", "https://x.pl/cookies", "Ta strona używa plików cookie."),
  ...extra,
] });

describe("what a quoting model is built from: the knowledge the chat answers from", () => {
  it("the pages with offer passages that Jev reads as the offer (their offer text, no keywords, no reviews), and the order's conditions", async () => {
    files.set("tenants/t/knowledge-catalog.json", JSON.stringify(catalogue()));
    const { pricingSource } = await import("../src/pricing/build-job.js");
    const src = (await pricingSource("t", "m"))!;
    expect(src.pages).toEqual([
      { url: "https://x.pl/slub", text: "Summary.\n\nPakiet Komfort 3000 zł\n\nMakijaż ślubny w studiu lub z dojazdem" },
      { url: "https://x.pl/faq", text: "Jak zamówić? Dojazd 100 zł." },
    ]);
    expect(src.terms).toEqual([{ url: "https://x.pl/regulamin", text: "Koszt dostawy wynosi 19,5 zł.\n\nZadatek 30% przy rezerwacji." }]);
  });
  it("the terms are bounded: the passages Jev is surest of first", async () => {
    files.set("tenants/t/knowledge-catalog.json", JSON.stringify(catalogue([chunk("policies", "https://x.pl/regulamin", "Reklamacje. " + "x".repeat(11990))])));
    const { pricingSource } = await import("../src/pricing/build-job.js");
    const src = (await pricingSource("t", "m"))!;
    expect(src.terms[0].text).toContain("Koszt dostawy");
    expect(src.terms[0].text.length).toBeLessThanOrEqual(12000);
  });
  it("Jev not answering: the pages with a pricing, services or products passage; no terms", async () => {
    files.set("tenants/t/knowledge-catalog.json", JSON.stringify(catalogue()));
    jev.down = true;
    const { pricingSource } = await import("../src/pricing/build-job.js");
    const src = (await pricingSource("t", "m"))!;
    expect(src.pages.map((p) => p.url)).toEqual(["https://x.pl/slub", "https://x.pl/blog/pedzle"]);
    expect(src.terms).toEqual([]);
    jev.down = false;
  });
  it("a model built from the knowledge is used while that knowledge is the same: a review changing does not matter, a price does", async () => {
    files.set("tenants/t/knowledge-catalog.json", JSON.stringify(catalogue()));
    const m = await import("../src/pricing/model.js");
    const { pricingSource } = await import("../src/pricing/build-job.js");
    const src = (await pricingSource("t", "m"))!;
    await m.savePricing({ tenantId: "t", from: "knowledge", hash: src.hash, builtAt: "2026-11-26T00:00:00Z", model: "m", costUsd: 0, missing: [], parts: [{ catalog: { business: "x", currency: "PLN", shared: [], items: [] }, code: "", source: "", model: "m" }] });
    expect((await m.loadCurrentPricing("t"))?.hash).toBe(src.hash);
    const c = catalogue(); c.chunks[2].content = "Bardzo polecam!";
    files.set("tenants/t/knowledge-catalog.json", JSON.stringify(c));
    expect(await m.loadCurrentPricing("t")).not.toBeNull();
    c.chunks[0].content = "Pakiet Komfort 3200 zł";
    files.set("tenants/t/knowledge-catalog.json", JSON.stringify(c));
    expect(await m.loadCurrentPricing("t")).toBeNull();
  });
});
