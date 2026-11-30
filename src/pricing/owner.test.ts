import { describe, it, expect } from "vitest";
import { quoteBusiness, catalogFor, type PricingBusiness } from "./model.js";

// Two parts of one shop: the category list (names and symbols, no price) built first, the product pages second.
const part = (items: { id: string; inputs: string[] }[], body: string) => ({
  catalog: { business: "shop", currency: "PLN", shared: [], items: items.map((i) => ({ id: i.id, name: i.id, inputs: i.inputs.map((name) => ({ name, meaning: name, type: "number" as const })) })) },
  code: `const catalog = {}; function needs() { return []; } function quote(r) { return { lines: r.lines.map(function (l) { ${body} }), total: null, rules: [] }; }`,
  source: "", model: "",
});
const list = part([{ id: "SH-1", inputs: [] }, { id: "SH-2", inputs: [] }], `return { item: l.item, status: "on_request", note: "no price on the pages" };`);
const products = part([{ id: "SH-1", inputs: ["weight_kg"] }], `return l.inputs.weight_kg ? { item: l.item, status: "price", amount: 95 * l.inputs.weight_kg } : { item: l.item, status: "needs", needs: ["weight_kg"] };`);
const shop = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [list, products] });

describe("an item that several parts of a quoting model have", () => {
  it("is quoted by the part that prices it, not by the first part that names it", async () => {
    const q = await quoteBusiness(shop(), { context: {}, lines: [{ item: "SH-1", inputs: { weight_kg: 2 } }] });
    expect(q.lines).toHaveLength(1);
    expect(q.lines[0]).toMatchObject({ status: "price", amount: 190 });
  });
  it("stays with the only part that has it, also when that part has no price", async () => {
    const q = await quoteBusiness(shop(), { context: {}, lines: [{ item: "SH-2", inputs: {} }] });
    expect(q.lines[0].status).toBe("on_request");
  });
  it("is shown to the reader once, with the inputs of the part that prices it", async () => {
    const c = await catalogFor(shop());
    expect(c.items.map((i) => i.id)).toEqual(["SH-2", "SH-1"]);
    expect(c.items.find((i) => i.id === "SH-1")!.inputs.map((x) => x.name)).toEqual(["weight_kg"]);
  });
});

describe("a charge every part adds once per order", () => {
  // Each part knows the delivery fee from the terms and adds it when the order is delivered.
  const withFee = (id: string) => part([{ id, inputs: [] }, { id: "delivery", inputs: [] }], `return { item: l.item, status: "price", amount: l.item === "delivery" ? 19.5 : 190 }; }).concat(r.context.delivery && !r.lines.some(function (l) { return l.item === "delivery"; }) ? [{ item: "delivery", status: "price", amount: 19.5 }] : []).map(function (l) { return l;`);
  const two = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [withFee("A"), withFee("B")] });
  it("is counted once when it is also asked for as a line", async () => {
    const q = await quoteBusiness(two(), { context: { delivery: true }, lines: [{ item: "B", inputs: {} }, { item: "delivery", inputs: {} }] });
    expect(q.lines.filter((l) => l.item === "delivery")).toHaveLength(1);
    expect(q.total).toEqual({ min: 209.5, max: 209.5 });
  });
  it("is counted once when two parts add it", async () => {
    const q = await quoteBusiness(two(), { context: { delivery: true }, lines: [{ item: "A", inputs: {} }, { item: "B", inputs: {} }] });
    expect(q.lines.filter((l) => l.item === "delivery")).toHaveLength(1);
    expect(q.total).toEqual({ min: 399.5, max: 399.5 });
  });
});

describe("a value the reader gives in a form code does not count", () => {
  const cat = { business: "x", currency: "PLN", shared: [{ name: "guests", meaning: "number of guests", type: "number" as const }], items: [{ id: "menu", name: "Wedding menu", inputs: [] }] };
  it("is asked for again, and the plain number is taken", async () => {
    const { read } = await import("./model.js");
    const answers = ['{"context": {"guests": {"value": 80, "unit": "persons"}}, "needs": [{"what": "wedding", "options": [{"item": "menu", "inputs": {}}]}]}', '{"context": {"guests": 80}, "needs": [{"what": "wedding", "options": [{"item": "menu", "inputs": {}}]}]}'];
    const asked: string[] = [];
    const req = await read("a wedding for 80", cat, async (_s, user) => { asked.push(user); return answers[asked.length - 1]; });
    expect(req.context).toEqual({ guests: 80 });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("guests");
  });
  it("a period or a conversion is a form code counts: not asked again", async () => {
    const { read } = await import("./model.js");
    let n = 0;
    await read("soup for 8", cat, async () => { n++; return '{"context": {"guests": {"amount": 8, "equals": {"input": 1, "given": 4}}}, "needs": [{"what": "w", "options": [{"item": "menu", "inputs": {}}]}]}'; });
    expect(n).toBe(1);
  });
});

describe("a charge a part adds under its own id", () => {
  // The make-up part asks nothing of travel; the travel line is asked for from the first part, and the second part -
  // built from another page - adds its own travel item ("dojazd_2") with the same name and amount.
  const named = (items: { id: string; name: string }[], body: string) => ({
    catalog: { business: "x", currency: "PLN", shared: [], items: items.map((i) => ({ ...i, inputs: [] })) },
    code: `const catalog = {}; function needs() { return []; } function quote(r) { var out = r.lines.map(function (l) { ${body} }); if (r.context.travel) out.push(EXTRA); return { lines: out.filter(Boolean), total: null, rules: [] }; }`,
    source: "", model: "",
  });
  const a = named([{ id: "dojazd", name: "Dojazd do klientki" }], `return { item: l.item, status: "price", amount: 100 };`);
  const b = named([{ id: "makijaz", name: "Makijaż" }, { id: "dojazd_2", name: "Dojazd do klientki" }], `return { item: l.item, status: "price", amount: 300 };`);
  const withExtra = (p: typeof a, extra: string) => ({ ...p, code: p.code.replace("EXTRA", extra) });
  const pb = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [withExtra(a, "null"), withExtra(b, `{ item: "dojazd_2", status: "price", amount: 100 }`)] });
  it("is not counted next to the same charge asked for as a line: the total is over the lines shown", async () => {
    const q = await quoteBusiness(pb(), { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }, { item: "dojazd", inputs: {} }] });
    expect(q.lines.map((l) => l.item).sort()).toEqual(["dojazd", "makijaz"]);
    expect(q.total).toEqual({ min: 400, max: 400 });
  });
  it("stays when nothing else in the quote reads the same", async () => {
    const q = await quoteBusiness(pb(), { context: { travel: true }, lines: [{ item: "makijaz", inputs: {} }] });
    expect(q.total).toEqual({ min: 400, max: 400 });
    expect(q.lines.map((l) => l.item).sort()).toEqual(["dojazd_2", "makijaz"]);
  });
});

describe("the options the reader gives for one need", () => {
  const two = part([{ id: "A", inputs: [] }, { id: "A2", inputs: [] }, { id: "B", inputs: [] }, { id: "C", inputs: [] }],
    `return l.item === "C" ? { item: l.item, status: "on_request" } : { item: l.item, status: "price", amount: l.item === "B" ? 480 : 200 };`);
  const one = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [two] });
  const opt = (...ids: string[]) => ids.map((item) => ({ item, inputs: {}, need: "n0" }));
  it("that come to the same amount are one line, and the need has a total", async () => {
    const q = await quoteBusiness(one(), { context: {}, lines: opt("A", "A2") });
    expect(q.lines.map((l) => l.item)).toEqual(["A"]);
    expect(q.total).toEqual({ min: 200, max: 200 });
  });
  it("an option with no amount goes when another has one", async () => {
    const q = await quoteBusiness(one(), { context: {}, lines: opt("A", "C") });
    expect(q.lines.map((l) => l.item)).toEqual(["A"]);
  });
  it("options that differ in what the customer pays stay options; alone, an unpriced line stays", async () => {
    expect((await quoteBusiness(one(), { context: {}, lines: opt("A", "B") })).lines.map((l) => [l.item, !!l.alternative])).toEqual([["A", false], ["B", true]]);
    expect((await quoteBusiness(one(), { context: {}, lines: opt("C") })).lines[0].status).toBe("on_request");
  });
});

describe("the same item asked for twice", () => {
  const cakes = part([{ id: "cake", inputs: ["weight_kg"] }, { id: "delivery", inputs: [] }], `return { item: l.item, status: "price", amount: l.item === "delivery" ? 19.5 : 95 * l.inputs.weight_kg }; }).concat(r.context.delivery ? [{ item: "delivery", status: "price", amount: 19.5 }] : []).map(function (l) { return l;`);
  const shop2 = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [cakes] });
  it("is two lines in the total, and what the part adds once per order is added once", async () => {
    const q = await quoteBusiness(shop2(), { context: { delivery: true }, lines: [{ item: "cake", inputs: { weight_kg: 2 }, need: "n0" }, { item: "cake", inputs: { weight_kg: 2 }, need: "n1" }] });
    expect(q.lines.map((l) => [l.item, l.amount])).toEqual([["cake", 190], ["delivery", 19.5], ["cake", 190]]);
    expect(q.total).toEqual({ min: 399.5, max: 399.5 });
  });
  it("also when the reader put both under one need", async () => {
    const q = await quoteBusiness(shop2(), { context: {}, lines: [{ item: "cake", inputs: { weight_kg: 2 }, need: "n0" }, { item: "cake", inputs: { weight_kg: 2 }, need: "n0" }] });
    expect(q.total).toEqual({ min: 380, max: 380 });
    expect(q.lines.every((l) => !l.alternative)).toBe(true);
  });
});

describe("the same item twice that is not two pieces", () => {
  const hire = part([{ id: "mixer", inputs: ["hours"] }], `return { item: l.item, status: "price", amount: l.inputs.hours >= 24 ? 70 : 20 * l.inputs.hours };`);
  const one = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [hire] });
  it("under one need with other inputs it is an option (by the hour or by the day), not a second piece", async () => {
    const q = await quoteBusiness(one(), { context: {}, lines: [{ item: "mixer", inputs: { hours: 5 }, need: "n0" }, { item: "mixer", inputs: { hours: 24 }, need: "n0" }] });
    expect(q.total).toEqual({ min: 70, max: 100 });
    expect(q.lines.filter((l) => l.alternative)).toHaveLength(1);
  });
});

describe("a shared input that is not the same for every line", () => {
  // The compactor has its own "hours"; the trencher reads the order's shared "hours" only.
  const hire: any = part([{ id: "compactor", inputs: ["hours"] }, { id: "trencher", inputs: [] }], `var h = l.inputs.hours != null ? l.inputs.hours : r.context.hours; return h == null ? { item: l.item, status: "needs", needs: ["hours"] } : { item: l.item, status: "price", amount: (l.item === "trencher" ? 450 : 120) * h / 24 };`);
  hire.catalog.shared = [{ name: "hours", meaning: "rental time", type: "number" }];
  const one = (): PricingBusiness => ({ tenantId: "t", hash: "", builtAt: "", model: "", costUsd: 0, missing: [], parts: [hire] });
  it("given on the lines, each line is quoted with its own value", async () => {
    const q = await quoteBusiness(one(), { context: {}, lines: [{ item: "compactor", inputs: { hours: 48 }, need: "n0" }, { item: "trencher", inputs: { hours: 24 }, need: "n1" }] });
    expect(q.lines.map((l) => [l.item, l.amount])).toEqual([["compactor", 240], ["trencher", 450]]);
    expect(q.total).toEqual({ min: 690, max: 690 });
  });
  it("on one line only, the other lines keep the order's", async () => {
    const q = await quoteBusiness(one(), { context: { hours: 48 }, lines: [{ item: "compactor", inputs: {}, need: "n0" }, { item: "trencher", inputs: { hours: 24 }, need: "n1" }] });
    expect(q.total).toEqual({ min: 690, max: 690 });
  });
});
