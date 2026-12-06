import { describe, it, expect } from "vitest";
import { quoteBusiness, renderQuote, catalogOf, type PricingBusiness, type PricingModel } from "./model.js";

const part = (items: { id: string; name: string; price: number; order?: boolean; advance?: boolean }[]): PricingModel => ({
  catalog: { business: "B", currency: "PLN", shared: [], items: items.map((i) => ({ id: i.id, name: i.name, inputs: [], ...(i.order ? { order: true } : {}), ...(i.advance ? { advance: true } : {}) })) },
  code: `const P = ${JSON.stringify(Object.fromEntries(items.map((i) => [i.id, i.price])))};
function needs() { return []; }
function quote(r) { return { lines: r.lines.map((l) => ({ item: l.item, status: "price", amount: P[l.item] })), total: null, rules: [] }; }`,
  source: "", model: "test",
});
const pb: PricingBusiness = { tenantId: "t", hash: "h", builtAt: "2026-12-06", model: "test", costUsd: 0, missing: [], parts: [
  part([{ id: "wedding", name: "Wedding package", price: 5500 }]),
  part([{ id: "deposit", name: "Deposit", price: 800, order: true, advance: true }, { id: "travel", name: "Travel", price: 100, order: true }]),
] };

describe("an advance on the order's own price (a deposit)", () => {
  it("is priced on its line and left out of the total", async () => {
    const q = await quoteBusiness(pb, { context: {}, lines: [{ item: "wedding", inputs: {} }, { item: "deposit", inputs: {} }, { item: "travel", inputs: {} }] });
    expect(q.lines.find((l) => l.item === "deposit")).toMatchObject({ status: "price", amount: 800 });
    expect(q.total).toEqual({ min: 5600, max: 5600 });
    expect(renderQuote(catalogOf(pb), [q]).text).toContain("in no total");
  });
  it("asked on its own has its amount and no total", async () => {
    const q = await quoteBusiness(pb, { context: {}, lines: [{ item: "deposit", inputs: {} }] });
    expect(q.lines[0]).toMatchObject({ status: "price", amount: 800 });
    expect(q.total).toBeNull();
  });
});
