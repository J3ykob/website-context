import { describe, it, expect } from "vitest";
import { twinItems, catalogFor, type PricingBusiness, type PricingModel } from "./model.js";

const part = (items: { id: string; name: string; price?: number; order?: boolean }[]): PricingModel => ({
  catalog: { business: "B", currency: "PLN", shared: [], items: items.map((i) => ({ id: i.id, name: i.name, inputs: [], ...(i.order ? { order: true } : {}) })) },
  code: `const P = ${JSON.stringify(Object.fromEntries(items.map((i) => [i.id, i.price ?? null])))};
function needs() { return []; }
function quote(r) { return { lines: r.lines.map((l) => (P[l.item] != null ? { item: l.item, status: "price", amount: P[l.item] } : { item: l.item, status: "on_request" })), total: null, rules: [] }; }`,
  source: "", model: "test",
});
const business = (): PricingBusiness => ({ tenantId: "t", hash: "h", builtAt: "2026-12-04", model: "test", costUsd: 0, missing: [], parts: [
  part([{ id: "facepainting", name: "Facepainting" }, { id: "strands", name: "Hair strands" }, { id: "travel", name: "Travel", price: 100, order: true }]),
  part([{ id: "malowanie", name: "Malowanie twarzy", price: 200 }, { id: "pasma", name: "Pasma" }, { id: "cut", name: "Cut", price: 50 }, { id: "strzyzenie", name: "Strzyżenie", price: 60 }]),
] });
const says = (groups: unknown) => async () => JSON.stringify({ groups });

describe("the same product or service under several ids", () => {
  it("hides the unpriced twin of a priced item, and all but the first of an unpriced group", async () => {
    const pb = business();
    pb.twins = await twinItems(pb, says([["facepainting", "malowanie"], ["strands", "pasma"]]));
    expect(pb.twins).toEqual([{ items: ["malowanie", "facepainting"], priced: 1 }, { items: ["strands", "pasma"], priced: 0 }]);
    expect((await catalogFor(pb)).items.map((i) => i.id)).toEqual(["strands", "travel", "malowanie", "cut", "strzyzenie"]);
  });
  it("keeps every member that has a price", async () => {
    const pb = business();
    pb.twins = await twinItems(pb, says([["cut", "strzyzenie"]]));
    expect(pb.twins).toEqual([{ items: ["cut", "strzyzenie"], priced: 2 }]);
    expect((await catalogFor(pb)).items).toHaveLength(7);
  });
  it("takes only the catalogue's own ids, each once, and no order charge", async () => {
    const pb = business();
    expect(await twinItems(pb, says([["facepainting", "nope"], ["travel", "cut"], ["facepainting", "malowanie"], ["malowanie", "pasma", "strands"]]))).toEqual([{ items: ["malowanie", "facepainting"], priced: 1 }, { items: ["pasma", "strands"], priced: 0 }]);
  });
  it("is undefined when the answer is no grouping", async () => {
    expect(await twinItems(business(), async () => "sorry")).toBeUndefined();
  });
});
