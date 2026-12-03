import { describe, it, expect, vi } from "vitest";

// Jev: "travel" items are one charge, whatever they are called; `jev.calls` counts the questions asked.
const jev = { calls: 0, down: false };
vi.mock("../llm/jev.js", () => ({
  jevAsk: async (state: { added: string; others: string[] }) => { jev.calls++; return jev.down ? null : Object.fromEntries(state.others.map((o, k) => [`s${k}`, { noul: /Dojazd/.test(state.added) && /Dojazd/.test(o) ? 0.95 : 0.05 }])); },
}));
import { quoteBusiness, type PricingBusiness } from "./model.js";

const part = (items: { id: string; name: string }[], prices: Record<string, number>, extra: string) => ({
  catalog: { business: "x", currency: "PLN", shared: [], items: items.map((i) => ({ ...i, inputs: [] })) },
  code: `const catalog = {}; const P = ${JSON.stringify(prices)}; function needs() { return []; } function quote(r) { var out = r.lines.map(function (l) { return { item: l.item, status: "price", amount: P[l.item] }; }); if (r.context.travel && ${extra}) out.push(${extra}); return { lines: out, total: null, rules: [] }; }`,
  source: "", model: "",
});
// The make-up part adds its own travel; the booking-page part has the travel under another id and another name.
const pb = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [
  part([{ id: "makijaz", name: "Makijaż okolicznościowy" }, { id: "dojazd", name: "Dojazd do klientki" }], { makijaz: 300, dojazd: 100 }, `{ item: "dojazd", status: "price", amount: 100 }`),
  part([{ id: "dojazd_warszawa", name: "Dojazd na terenie Warszawy" }, { id: "kepki", name: "Kępki rzęs" }], { dojazd_warszawa: 100, kepki: 100 }, "null"),
] });

describe("the same charge under another id and another name", () => {
  it("is counted once: the line the part added goes, the one asked for stays", async () => {
    const q = await quoteBusiness(pb(), { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }, { item: "dojazd_warszawa", inputs: {} }] });
    expect(q.lines.map((l) => l.item).sort()).toEqual(["dojazd_warszawa", "makijaz"]);
    expect(q.total).toEqual({ min: 400, max: 400 });
  });
  it("another thing with the same amount is not taken for it", async () => {
    const q = await quoteBusiness(pb(), { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }, { item: "kepki", inputs: {} }] });
    expect(q.lines.map((l) => l.item).sort()).toEqual(["dojazd", "kepki", "makijaz"]);
    expect(q.total).toEqual({ min: 500, max: 500 });
  });
  it("is asked once per pair for a loaded model, and never when no part added a line", async () => {
    const model = pb();
    jev.calls = 0;
    const req = { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }, { item: "dojazd_warszawa", inputs: {} }] };
    await quoteBusiness(model, req); await quoteBusiness(model, req);
    expect(jev.calls).toBe(1);
    await quoteBusiness(model, { context: {}, lines: [{ item: "makijaz", inputs: {} }, { item: "dojazd_warszawa", inputs: {} }] });
    expect(jev.calls).toBe(1);
  });
  it("Jev not answering: both stay (nothing is dropped on a guess)", async () => {
    jev.down = true;
    const q = await quoteBusiness(pb(), { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }, { item: "dojazd_warszawa", inputs: {} }] });
    expect(q.total).toEqual({ min: 500, max: 500 });
    jev.down = false;
  });
});

describe("the order items of separately built parts, merged once at the build", () => {
  const flagged = (): PricingBusiness => { const m = pb(); m.parts[0].catalog.items[1].order = true; m.parts[1].catalog.items[0].order = true; return m; };
  it("the build reads which of them are one thing; the one that quotes it comes first", async () => {
    const { mergeOrderItems } = await import("./model.js");
    expect(await mergeOrderItems(flagged().parts)).toEqual([["0:dojazd", "1:dojazd_warszawa"]]);
  });
  it("quoting then needs no reading: the added charge goes by its class, and the reader sees one travel item", async () => {
    const { mergeOrderItems, catalogFor } = await import("./model.js");
    const model = flagged(); model.same = await mergeOrderItems(model.parts);
    jev.calls = 0;
    const q = await quoteBusiness(model, { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }, { item: "dojazd_warszawa", inputs: {} }] });
    expect(q.total).toEqual({ min: 400, max: 400 });
    expect(jev.calls).toBe(0);
    expect((await catalogFor(model)).items.map((i) => i.id)).toEqual(["makijaz", "dojazd", "kepki"]);
  });
  it("an item no part marks as the order's is left alone; Jev not answering leaves the model without the merge", async () => {
    const { mergeOrderItems } = await import("./model.js");
    expect(await mergeOrderItems(pb().parts)).toEqual([]);
    jev.down = true;
    expect(await mergeOrderItems(flagged().parts)).toBeUndefined();
    jev.down = false;
  });
});

// One part has the delivery as a choice of the product, another as an order item of its own.
const code = (body: string) => `const catalog = {}; function needs() { return []; } function quote(r) { var out = r.lines.map(function (l) { ${body} }); return { lines: out, total: null, rules: [] }; }`;
const inside = (extra: number, order = true): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], same: [], parts: [
  { catalog: { business: "x", currency: "PLN", shared: [], items: [{ id: "voucher", name: "Voucher prezentowy na lekcje", inputs: [{ name: "form", meaning: "", type: "choice", options: ["pdf", "locker"] }] }] }, code: code(`return { item: l.item, status: "price", amount: l.inputs.form === "locker" ? 915.99 : 899 };`), source: "", model: "" },
  { catalog: { business: "x", currency: "PLN", shared: [], items: [{ id: "wysylka", name: "Wysyłka do paczkomatu", inputs: [], order }] }, code: code(`return { item: l.item, status: "price", amount: ${extra} };`), source: "", model: "" },
] as any });
const ask = (form: string) => ({ context: {}, lines: [{ item: "voucher", inputs: { form } }, { item: "wysylka", inputs: {} }] });

describe("an order's charge asked for beside a line whose amount already has it", () => {
  it("is counted once and shown as included", async () => {
    const q = await quoteBusiness(inside(16.99), ask("locker"));
    expect(q.total).toEqual({ min: 915.99, max: 915.99 });
    expect(q.lines.find((l) => l.item === "wysylka")).toMatchObject({ status: "included", note: "already counted in the amount of Voucher prezentowy na lekcje" });
  });
  it("stays a line of its own when the product's amount does not have it", async () => {
    expect((await quoteBusiness(inside(16.99), ask("pdf"))).total).toEqual({ min: 915.99, max: 915.99 });
    expect((await quoteBusiness(inside(25), ask("locker"))).total).toEqual({ min: 940.99, max: 940.99 });
    expect((await quoteBusiness(inside(16.99, false), ask("locker"))).total).toEqual({ min: 932.98, max: 932.98 });
  });
});
