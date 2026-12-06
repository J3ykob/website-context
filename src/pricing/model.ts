/**
 * A business's quoting model (prototype, 2026-10-31): built ONCE from its own pages when it is scraped, run
 * for every question. Replaces the hand-written recipe rules (recipe.ts), whose catalogue of pricing schemes
 * (fixed, per unit, period rates, tiers...) needed new code for every scheme it did not know.
 *
 *   text -> structure (model, once):  the pages become a program - a catalogue (items, their inputs and the
 *                                     business's shared inputs) and two pure functions:
 *                                       needs(request)  -> what is still missing, per line
 *                                       quote(request)  -> per line a price / range / needs / on request,
 *                                                          cross-item rules (packages, minimums, travel), total
 *   verified (model + code):          a second model writes test requests and their expected quotes from
 *                                     the same pages; the program must agree (numbers compared, not text)
 *   text -> structure (model, live):  the customer's message -> a request in the catalogue's terms
 *   structure -> structure (code):    the business's own program computes the quote
 *
 * The program runs in QuickJS (a JavaScript engine compiled to WebAssembly): its own memory, a time limit,
 * nothing but plain JavaScript - the code is written by a model from pages anyone can edit, so it must not
 * reach our process (node:vm is not a security boundary).
 *
 * Large businesses are built in parts (groups of pages, the rules pages - terms, transport - in every part);
 * a quote goes to the part that owns each line. Stored per business with a fingerprint of its pages: rebuilt
 * only when they change.
 */
import { createHash } from "node:crypto";
import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";
import { countInputs, readingsOf, isPartialDate, todayLine, type TimeUnit } from "./quantity.js";

export interface InputSpec { name: string; meaning: string; type: "number" | "boolean" | "choice" | "date" | "text"; unit?: string; options?: string[] }
export interface CatalogItem { id: string; name: string; inputs: InputSpec[]; note?: string; /** a charge or condition of the whole order that quote() may add by itself */ order?: boolean; /** an advance on the order's own price (a deposit): priced, never in a total */ advance?: boolean }
export interface Catalog { business: string; currency: string; shared: InputSpec[]; items: CatalogItem[] }
export interface Request { context: Record<string, unknown>; lines: { item: string; inputs: Record<string, unknown>; need?: string }[]; /** other complete ways to cover the same request (a package in place of single items) - each quoted on its own */ ways?: { what: string; lines: Request["lines"] }[]; /** things asked for that no catalogue item is for, in the reader's words */ unlisted?: string[] }
export interface QuoteLine { item: string; status: "price" | "range" | "needs" | "on_request" | "not_offered" | "included"; amount?: number; min?: number; max?: number | null; needs?: string[]; note?: string; need?: string; alternative?: boolean }
export interface Quote { lines: QuoteLine[]; total?: { min: number; max: number | null } | null; rules?: string[] }
export interface PricingModel { catalog: Catalog; code: string; source: string; model: string; /** the ids of the order-wide items it was built to use (buildBusiness) */ order?: string[]; verified?: { cases: number; agreed: number; problems: string[] } }

// `stable`: how many opening characters of `user` are the same on every call for this business (the catalogue) - a
// caller may send them as a block of their own, so the provider bills the repeat as cached input. Ignoring it is fine.
export type Llm = (system: string, user: string, maxTokens?: number, stable?: number) => Promise<string>;

/** The first complete JSON value (object) in a model's answer. */
function firstJson(c: string): any {
  const start = c.indexOf("{");
  if (start < 0) throw new Error("no JSON");
  let depth = 0, inStr = false, esc = false;
  for (let k = start; k < c.length; k++) {
    const ch = c[k];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(c.slice(start, k + 1));
  }
  throw new Error("unfinished JSON");
}
/** The program between the first ``` fence (a model writes it as a code block). */
function codeBlock(c: string): string {
  const a = c.indexOf("```");
  if (a < 0) return c.trim();
  const b = c.indexOf("\n", a), e = c.indexOf("```", b + 1);
  return c.slice(b + 1, e < 0 ? undefined : e).trim();
}

// ── The sandbox ──
const engine = getQuickJS();
/** Runs `fn` of the program on `arg` in QuickJS (32 MB, `ms` time limit); throws on error or timeout. */
export async function run(code: string, fn: "needs" | "quote" | "catalog", arg: unknown, ms = 200): Promise<any> {
  const rt = (await engine).newRuntime();
  rt.setMemoryLimit(32 * 1024 * 1024);
  rt.setMaxStackSize(1024 * 1024);
  rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + ms));
  const ctx = rt.newContext();
  try {
    const call = fn === "catalog" ? "catalog" : `${fn}(${JSON.stringify(JSON.parse(JSON.stringify(arg ?? null)))})`;
    const res = ctx.evalCode(`${code}\n;JSON.stringify(${call});`, "pricing.js");
    if (res.error) { const err = ctx.dump(res.error); res.error.dispose(); throw new Error(typeof err === "object" ? `${err?.name || "Error"}: ${err?.message || JSON.stringify(err)}` : String(err)); }
    const out = ctx.getString(res.value);
    res.value.dispose();
    return JSON.parse(out);
  } finally {
    ctx.dispose();
    rt.dispose();
  }
}

// ── Built once, when the business is scraped ──
const GENERATE = `You turn a business's own web pages into its quoting program - how it prices what it offers, as code.
Write ONE JavaScript program (no imports, no I/O, pure functions) that defines:

const catalog = { business, currency, shared: [InputSpec], items: [{ id, name, inputs: [InputSpec], note, order?, advance? }] };
  // InputSpec = { name, meaning, type: "number"|"boolean"|"choice"|"date"|"text", unit?, options? }
  // shared = inputs that apply to the whole order (date, venue distance, number of guests...)
  // items = every product or service the pages offer, each with the inputs ITS price needs (none for a fixed price)
  // order: true on an item that is a charge or condition of the WHOLE order, not a product - delivery, travel to the
  //   customer, a deposit, a minimum-order surcharge. Every line quote() adds by itself is such an item.
  // advance: true (with order: true) on an advance on the order's own price - a deposit (zadatek, zaliczka) paid first
  //   and counted into what the customer pays. Its line has status "price" with the amount the pages state, also
  //   when the customer asks for it on its own; the caller leaves it out of every total.
function needs(request) -> [{ item, missing: [input names] }]   // what is still missing for each line
function quote(request) -> { lines: [QuoteLine], total, rules }
  // request = { context: {shared input values}, lines: [{ item: id, inputs: {...} }] }
  // QuoteLine = { item, status: "price"|"range"|"needs"|"on_request"|"not_offered"|"included", amount?, min?, max?, needs?, note? }
  // total = { min, max } over priced lines (null when nothing is priced); rules = the rules you applied, short

Rules:
- Encode exactly what the pages state: every price, unit, minimum, tier, package, surcharge, discount, travel or
  delivery charge, and how they combine. Rules that span items (a package replacing single services, a fee
  charged once per order, a minimum order) go in quote().
- A price the pages do not give -> status "on_request". Never invent a price or a typical value.
- An item's id: the product's own code or symbol exactly as the pages print it, when they print one (the same
  product on another page then gets the same id); otherwise a short id of your own.
- These pages may be only some of the business's pages. A product a list here only names, without its price, may
  have its price on a page of its own: such an item is "on_request" here, and its note does not say that the
  business or its site gives no price.
- status is EXACTLY one of "price", "range", "needs", "on_request", "not_offered", "included" (no other words).
  "included" = its price is part of another item's price (a service inside a package): say which in the note -
  never "price" 0 for that ("price" 0 only when the pages say it is free).
- An input missing from the request: if a price can still be given (the options the customer did not choose,
  each priced) -> status "range" over them; status "needs" (with the input names) ONLY when no price can be given
  without it (e.g. per-guest pricing without the number of guests). Never assume a value.
- A price that holds under a condition the customer did not mention (within 50 km, on weekdays, for up to 100
  guests) -> give that price with the condition in the note; do not withhold it to ask first.
- Where the customer may choose a way of paying (a rate per hour or per day, a weekly rate), quote the cheapest
  for the customer and do not make it an input - the duration is the input. Options that change WHAT is
  bought (a menu, a package, a size) are inputs; if not chosen, give the range over the priced options.
- Several prices with no stated rule for which applies -> status "range".
- One input per quantity, in one unit (a duration is total hours, never days + hours side by side).
- Items that cover a fixed amount (a package of 5 h, 80 photos, 100 guests) take the amount the customer needs as
  an input, so quote() can tell whether the item covers it (extended by the stated extra-hour price, or "not_offered").
- A line may name a NEED instead of an item ({"item": "need", "inputs": {"what": "...", ...}}) or several items that
  could cover it; when packages and single items can both cover what is asked (a package for 5 people vs
  4 single services), quote() picks the cheapest combination that covers it and says so in the note.
Answer with the program in one \`\`\`js code block, nothing else.`;

/** The page text one part is generated from (stored with it: a part built from the same text is not built again). */
export const sourceOf = (pages: { url: string; text: string }[]) => pages.map((p) => `### ${p.url}\n${p.text}`).join("\n\n").slice(0, 60000);

export interface OrderItem { id: string; name: string }
/** The business's quoting model from the text of its price pages; `feedback` = what a previous version got wrong. */
export async function generate(business: string, pages: { url: string; text: string }[], llm: Llm, model: string, feedback?: { code: string; problems: string[] }, sharedSoFar: InputSpec[] = [], orderItems: OrderItem[] = []): Promise<PricingModel> {
  const source = sourceOf(pages);
  const fix = !feedback ? "" : feedback.code
    ? `\n\nA previous version of the program:\n\`\`\`js\n${feedback.code}\n\`\`\`\nIt disagreed with these checks written from the pages - correct the program where the pages support the check:\n- ${feedback.problems.slice(0, 15).join("\n- ")}`
    : `\n\nMake sure of this:\n- ${feedback.problems.slice(0, 30).join("\n- ")}`;
  // The business's other parts already named their shared inputs: the same names for the same things (Rentbud's
  // parts said "godziny" and "hours" - the reader used one, the other part's program never saw the duration).
  const vocab = sharedOf(sharedSoFar).length ? `\n\nShared inputs this business's other programs already use - for the same thing use exactly the same name and unit:\n${sharedOf(sharedSoFar).map((x) => `- ${x.name}${x.unit ? ` (${x.unit})` : ""}: ${x.meaning}`).join("\n")}` : "";
  // The same for the items of the whole order (buildBusiness): one id for one thing in every part.
  const order = orderItems.length ? `\n\nItems of the whole order that this business's other programs already define (charges made once per order, from its terms) - when these pages' rules use one, give it exactly this id, and define no other item for the same thing:\n${orderItems.map((x) => `- ${x.id}: ${x.name}`).join("\n")}` : "";
  const code = codeBlock(await llm(GENERATE, `Business: ${business}\n\nIts pages:\n${source}${vocab}${order}${fix}`, 8000));
  const catalog = (await run(code, "catalog", null)) as Catalog; // read through the sandbox too
  return { catalog, code, source, model };
}

const STATUSES = new Set(["price", "range", "needs", "on_request", "not_offered", "included"]);
/** The interface, checked by code: shapes and status values (structure only). */
function contractProblems(q: any): string[] {
  if (!q || !Array.isArray(q.lines)) return ["quote() must return { lines: [...] }"];
  return q.lines.flatMap((l: any) => !STATUSES.has(l?.status) ? [`status "${l?.status}" is not one of price/range/needs/on_request/not_offered/included`]
    : l.status === "price" && typeof l.amount !== "number" ? [`${l.item}: status price without a numeric amount`]
    : l.status === "range" && typeof l.min !== "number" ? [`${l.item}: status range without a numeric min`] : []);
}

/** Generate -> verify -> regenerate with the disagreements (up to `rounds` more), keeping the best version. */
export async function build(business: string, pages: { url: string; text: string }[], gen: Llm, check: Llm, model: string, rounds = 2, missing: string[] = [], sharedSoFar: InputSpec[] = [], orderItems: OrderItem[] = []): Promise<PricingModel> {
  let best: PricingModel | null = null, feedback: { code: string; problems: string[] } | undefined = missing.length ? { code: "", problems: missing.slice(0, 30).map((n) => `the catalogue leaves out "${n}" - include it if these pages offer it`) } : undefined;
  let cases: any[] | null = null;
  for (let k = 0; k <= rounds; k++) {
    let pm: PricingModel;
    try { pm = await generate(business, pages, gen, model, feedback, sharedSoFar, orderItems); } catch (e) { feedback = feedback && { ...feedback, problems: [`the program did not run: ${(e as Error).message.slice(0, 120)}`, ...feedback.problems] }; continue; }
    cases ||= await writeCases(pm, check).catch(() => null); // the same independent checks for every version
    pm = await checkAgainst(pm, cases || []);
    if (!best || (pm.verified!.agreed > best.verified!.agreed)) best = pm;
    if (pm.verified!.problems.length === 0) break;
    feedback = { code: pm.code, problems: pm.verified!.problems };
  }
  if (!best) throw new Error("no program could be built");
  return best;
}

// ── Verified before it is used ──
const CASES = `You check a quoting program. From the business's pages ONLY (not from any program), write test requests and
the quote each must get. Cover: single items, several items in one order, edge values at every boundary the
pages state (tiers, free distance, minimums), a missing input (expected status "needs"), something the pages
do not price (expected "on_request"), and every item of the whole order (a deposit, travel, delivery - "order": true
in the catalogue) asked for on its own: a customer asks "how much is the deposit?" without naming a product, and the
amount the pages state for it is expected. Use the catalogue's item ids and input names.
Answer JSON: {"cases": [{"request": {"context": {}, "lines": [{"item": "...", "inputs": {}}]},
  "expected": {"lines": [{"item": "...", "status": "price|range|needs|on_request|not_offered|included", "amount": 0, "min": 0, "max": 0}], "total": {"min": 0, "max": 0} }, "why": "..."}]}
status is EXACTLY one of those six words ("included" = its price is part of another item's, e.g. inside a package). When the customer does not choose between options the business
prices, expect "range" over them (or "price" when the business takes the cheapest for the customer); expect
"needs" only when no price can be given without the input. 8 to 14 cases.`;

const close = (a?: number | null, b?: number | null) => a == null || b == null ? a == b : Math.abs(a - b) <= Math.max(0.5, Math.abs(b) * 0.005);

/** Test requests and their expected quotes, written from the pages only (never from the program). */
async function writeCases(pm: PricingModel, llm: Llm): Promise<any[]> {
  const j = firstJson(await llm(CASES, `Catalogue:\n${JSON.stringify(pm.catalog)}\n\nPages:\n${pm.source}`, 6000));
  // The checks obey the same interface (a case expecting a status that does not exist checks nothing).
  return (Array.isArray(j?.cases) ? j.cases : []).filter((c: any) => Array.isArray(c?.expected?.lines) && c.expected.lines.every((l: any) => STATUSES.has(l?.status)));
}

/** Program outputs against the cases (structure only: the interface, statuses and numbers). */
async function checkAgainst(pm: PricingModel, cases: any[]): Promise<PricingModel> {
  const problems: string[] = [];
  let agreed = 0;
  for (const c of cases) {
    let got: Quote;
    try { got = (await run(pm.code, "quote", c.request)) as Quote; } catch (e) { problems.push(`${c.why}: program error ${(e as Error).message.slice(0, 80)}`); continue; }
    const bad: string[] = [...contractProblems(got)];
    for (const want of c.expected?.lines || []) {
      const line = got.lines?.find((l) => l.item === want.item);
      if (!line) { bad.push(`${want.item}: missing`); continue; }
      if (want.status && line.status !== want.status) { bad.push(`${want.item}: ${line.status} vs ${want.status}`); continue; }
      if (want.status === "price" && !close(line.amount, want.amount)) bad.push(`${want.item}: ${line.amount} vs ${want.amount}`);
      if (want.status === "range" && (!close(line.min, want.min) || !close(line.max ?? null, want.max ?? null))) bad.push(`${want.item}: ${line.min}-${line.max} vs ${want.min}-${want.max}`);
    }
    if (bad.length) problems.push(`${c.why} -> ${bad.join("; ")}`); else agreed++;
  }
  return { ...pm, verified: { cases: cases.length, agreed, problems } };
}

/** One-shot verification of a given model (kept for callers that build elsewhere). */
export async function verify(pm: PricingModel, llm: Llm): Promise<PricingModel> {
  return checkAgainst(pm, await writeCases(pm, llm));
}

// ── For every question ──
// The customer's quantities are structure the program's inputs get after code counted them (src/pricing/quantity.ts):
// "from Friday to Monday" was read as 96 h at the cheapest mix = 480 zł where 3 doby = 360 zł (rentbud-1), and soup for 8
// people priced per litre stayed "needs: quantity" though the item says 1 l = 4 portions (sosnowydwor-3, iteration 5).
const READ = `You turn a customer's message into a request for this business's quoting program. Use ONLY the catalogue's
item ids and input names. Put an input only when the customer states it or it follows directly ("for a day" = 24 hours
when the input counts hours, "4x5 m" = 20 m², "the bride and 3 bridesmaids" = 4 people); leave out what they did not
say - never assume: a choice the customer did not make (which hall, which package or variant) is left out even when
one option fits what they said, and the program then gives every option that fits. A duration is not a choice of
rate ("6 hours" sets the duration, not "pay per hour"). An input's
value is one number in the catalogue's unit ("30 hours over two days" = 30 hours), or:
- a duration given by its start and end ("from Friday to Monday", "pick-up Saturday 8:00"): {"from": {"date":
  "YYYY-MM-DD", "time": "HH:MM" or null if no clock time is said ("in the morning" is none)}, "to": {...}} - code counts
  it in the input's unit;
- a quantity in another unit than the input's, converted as the item states it (soup "for 8 people", the item saying
  "1 l = 4 portions"): {"amount": 8, "equals": {"input": 1, "given": 4}}, with "whole": true when the input counts
  whole pieces or packs; when nothing states the conversion, leave the input out;
- a number the customer gives as a range ("80-90 guests", "2 or 3 kg"): {"min": 80, "max": 90} - both ends are quoted;
- a date not fully given ("a Saturday in 2027", "in June"): what was said of it, {"year": 2027, "month": 6,
  "weekday": "saturday"} - never a day of your own choosing.
An amount said only roughly ("half a day", "a few") is left out: the program asks the customer for it.
Every product or service asked for is a line - for each person or thing the item that is for them (a bridesmaid's
make-up is not the bride's). When several catalogue items could each cover the same ONE thing, they are OPTIONS of
that need - only the cheapest of them counts; items the customer would take TOGETHER are never options of one need
but a need each ("a room with breakfast" = the room, and the breakfasts). An item that covers SEVERAL of the things asked (a package) is no option
of one of them: give it in "other_ways" - a complete second answer to the whole request, the package with everything
asked for that it does not contain. An item that is not what the customer asks for, even
if it could do a similar job (a trencher when a mini excavator is asked for), is not an option: a thing asked for that
no catalogue item is for goes in "unlisted", named in a few words.
Shared inputs go in "context"; one that is not the same for every line (one machine for 2 days, another for 1 day)
goes on each line instead, with that line's value - never added up.
Answer JSON: {"context": {...}, "needs": [{"what": "<what the customer asks for>", "options": [{"item": "<id>", "inputs": {...}}]}],
"other_ways": [{"what": "<the package>", "needs": [...]}], "unlisted": ["<thing asked for>"]} ("other_ways" and
"unlisted" only when there are any; {"needs": []} when nothing matches). One need per thing asked; its options are the items that could each cover it.`;

// A big catalogue (a shop's 1,469 cakes = 280k chars of JSON) is shown to the reader one line per item - id,
// name, inputs - without notes and meanings; small ones whole (the notes say what a package covers).
const VIEW_FULL_MAX = 60_000;
function catalogView(c: Catalog): string {
  const full = JSON.stringify(c);
  if (full.length <= VIEW_FULL_MAX) return full;
  // The input's name exactly as the program reads it; unit and options in brackets (Rentbud: "godziny h" was read
  // as the input name "godziny h" and every rental came back "needs: godziny").
  const inp = (x: InputSpec) => `${x.name}${x.unit || x.options?.length ? ` (${[x.unit && `unit ${x.unit}`, x.options?.length && `one of ${x.options.join("/")}`].filter(Boolean).join("; ")})` : ""}`;
  return [`shared inputs (name: meaning): ${c.shared.map((x) => `${inp(x)}: ${x.meaning}`).join("; ") || "none"}`, "items (id | name | input names):",
    ...c.items.map((i) => `${i.id} | ${i.name}${i.inputs?.length ? ` | ${i.inputs.map(inp).join(", ")}` : ""}`)].join("\n");
}

/** Shared inputs without repeats (by name). */
function sharedOf(specs: InputSpec[]): InputSpec[] {
  const seen = new Set<string>();
  return specs.filter((x) => x?.name && !seen.has(x.name) && seen.add(x.name));
}

/** Input names in a reader's answer that neither the shared inputs nor the named item's inputs have. With
 * partShared (item id -> its part's shared input names): a context name the chosen items' parts do not read. */
function unknownInputs(j: any, catalog: Catalog, partShared?: Map<string, Set<string>>): string[] {
  const chosen = (Array.isArray(j?.needs) ? j.needs : []).flatMap((n: any) => (Array.isArray(n?.options) ? n.options : []).map((o: any) => o?.item));
  const shared = partShared && chosen.some((id: string) => partShared.has(id))
    ? new Set(chosen.flatMap((id: string) => [...(partShared.get(id) || [])]))
    : new Set(catalog.shared.map((x) => x.name));
  const own = new Map(catalog.items.map((i) => [i.id, new Set((i.inputs || []).map((x) => x.name))]));
  const bad = new Set<string>();
  for (const k of Object.keys(j?.context || {})) if (!shared.has(k)) bad.add(k);
  for (const n of Array.isArray(j?.needs) ? j.needs : []) for (const o of Array.isArray(n?.options) ? n.options : []) {
    const names = own.get(o?.item);
    if (names) for (const k of Object.keys(o?.inputs || {})) if (!names.has(k) && !shared.has(k)) bad.add(k);
  }
  return [...bad];
}

const WAYS_MAX = 3;
const UNLISTED_MAX = 5;
/** Input names whose value is an object that is none of the forms code counts (a period, a length, a conversion). */
function oddValues(j: any): string[] {
  const records: Record<string, unknown>[] = [j?.context || {}, ...(Array.isArray(j?.needs) ? j.needs : []).flatMap((n: any) => (Array.isArray(n?.options) ? n.options : []).map((o: any) => o?.inputs || {}))];
  return [...new Set(records.flatMap((rec) => Object.entries(rec).filter(([, v]) => v !== null && typeof v === "object" && readingsOf(v, "hour") === null && !isPartialDate(v)).map(([name]) => name)))];
}

// The same message read twice gives different requests: 20 price questions quoted 5 times each agreed on one quote
// in 74% of the quotes, 8 of 20 in all five (2026-12-03, temperature 0, one pinned provider) - and the odd reading is
// the costly one (a course AND the voucher for it: 2214,99 zł for 915,99 zł; two packages added up: 7700 zł).
// So a quote reads the message QUOTE_READS times at once and takes the reading closest to the others.
const QUOTE_READS = () => Math.max(1, Number(process.env.QUOTE_READS) || 3);
/** What a reading consists of, as comparable parts: its lines (item, item with inputs), each other way's items, whether anything is unlisted. */
function requestParts(r: Request): Set<string> {
  const way = (lines: Request["lines"]) => lines.map((l) => l.item).sort().join("+");
  return new Set([`all:${way(r.lines)}`, ...r.lines.flatMap((l) => [`item:${l.item}`, `line:${l.item}:${JSON.stringify(Object.entries(l.inputs || {}).sort())}`]), ...(r.ways || []).map((w) => `way:${way(w.lines)}`), `ways:${(r.ways || []).length}`, `unlisted:${r.unlisted?.length ? 1 : 0}`]);
}
/** Of several readings of one message, the one that shares the most with the others (structure only); the first of equals. */
export function centralRequest(reads: Request[]): Request {
  if (reads.length < 3) return reads[0];
  const parts = reads.map(requestParts);
  const alike = (a: Set<string>, b: Set<string>) => { const both = [...a].filter((x) => b.has(x)).length; return both / (a.size + b.size - both); };
  const score = parts.map((a, i) => parts.reduce((n, b, j) => (i === j ? n : n + alike(a, b)), 0));
  return reads[score.indexOf(Math.max(...score))];
}

/**
 * The customer's message as a request in the business's terms (text -> structure); its quantities as read - numbers,
 * periods, conversions (priceRequest counts them). `today`: what the dates are read against; `notes`: what the business's
 * own items say about the things asked for (their conversions - quoteResult reads with them when a line was left open).
 */
export async function read(message: string, catalog: Catalog, llm: Llm, partShared?: Map<string, Set<string>>, extra: { today?: string; notes?: string[] } = {}): Promise<Request> {
  const lead = `Catalogue:\n${catalogView(catalog)}`;
  const ask = `${lead}${extra.notes?.length ? `\n\nWhat our price list says about the items asked for:\n${extra.notes.map((n) => `- ${n}`).join("\n")}` : ""}\n\nToday: ${extra.today || todayLine()}\n\nCustomer: ${message}`;
  let j = firstJson(await llm(READ, ask, 1500, lead.length));
  // Input names the catalogue does not have (a structure check): asked once more with the valid names
  // (Rentbud's reader wrote "hours" for its "godziny" and every rental came back "needs").
  const unknown = unknownInputs(j, catalog, partShared);
  if (unknown.length) {
    const chosen: string[] = (Array.isArray(j?.needs) ? j.needs : []).flatMap((n: any) => (Array.isArray(n?.options) ? n.options : []).map((o: any) => o?.item)).filter(Boolean);
    const names = partShared ? [...new Set(chosen.flatMap((id) => [...(partShared.get(id) || [])]))] : catalog.shared.map((x) => x.name);
    const again = firstJson(await llm(READ, `${ask}\n\nYour previous answer used input names the chosen items do not read: ${unknown.join(", ")}. For these items use only these shared names: ${names.join(", ") || "none"}; and each item's own input names as listed. Answer the JSON again.`, 1500, lead.length));
    if (again && unknownInputs(again, catalog, partShared).length < unknown.length) j = again;
  }
  // Values in a form the contract does not have (a structure check): asked once more. A number of guests came as
  // {"value": 80, "unit": "persons"} when the catalogue gave the input no unit; code counts only the forms above, the
  // object went to the program as it was, and "a wedding for 80" got "needs: guests" (dworekstaropolski_com, 2026-11-25).
  const odd = oddValues(j);
  if (odd.length) {
    const again = firstJson(await llm(READ, `${ask}\n\nYour previous answer gave these inputs a value in a form that is not allowed: ${odd.join(", ")}. A value is one plain number in the catalogue's unit (80, not an object with a unit), a text or true/false as the input's type says, or one of the two forms described. Answer the JSON again.`, 1500, lead.length));
    if (again && oddValues(again).length < odd.length && unknownInputs(again, catalog, partShared).length <= unknownInputs(j, catalog, partShared).length) j = again;
  }
  // Needs with their options -> lines; the options of one need share its position as their "need" (structure, no text).
  const needs: any[] = Array.isArray(j?.needs) ? j.needs : [];
  // Only the catalogue's own ids (Sweet Home's reader invented "sh-6866" ids over a 1,469-item catalogue).
  const ids = new Set(catalog.items.map((i) => i.id));
  const linesOf = (ns: any[], pre: string) => ns.flatMap((n, k) => (Array.isArray(n?.options) ? n.options : []).filter((o: any) => typeof o?.item === "string" && ids.has(o.item)).map((o: any) => ({ item: o.item, inputs: o.inputs || {}, need: `${pre}${k}` })));
  const lines = linesOf(needs, "n");
  // Other complete ways (a package covering several of the things asked): each is quoted on its own, never mixed
  // with the first way's lines. At most WAYS_MAX.
  const ways = (Array.isArray(j?.other_ways) ? j.other_ways : []).slice(0, WAYS_MAX).map((w: any, k: number) => ({ what: String(w?.what || "").slice(0, 120), lines: linesOf(Array.isArray(w?.needs) ? w.needs : [], `w${k}n`) })).filter((w: { lines: unknown[] }) => w.lines.length);
  const unlisted = (Array.isArray(j?.unlisted) ? j.unlisted : []).filter((x: unknown) => typeof x === "string" && x.trim()).slice(0, UNLISTED_MAX).map((x: string) => x.trim().slice(0, 80));
  return { context: j?.context || {}, lines, ...(ways.length ? { ways } : {}), ...(unlisted.length ? { unlisted } : {}) };
}

// ── A whole business: parts, completeness, storage ──
const PART_CHARS = 40000; // page text per part (one generation call)
// No cap on parts by default (owner 2026-11-02: capped builds left 15-19 offer items out of the model);
// PRICING_MAX_PARTS sets one.
const MAX_PARTS = () => Number(process.env.PRICING_MAX_PARTS) || Infinity;
export interface PricingBusiness { tenantId: string; /** "knowledge": built from the knowledge catalogue, hash = knowledgeHash; absent: from the scrape's offer pages, hash = pagesHash */ from?: "knowledge"; hash: string; builtAt: string; model: string; parts: PricingModel[]; /** the same order item in several parts, as "<part>:<id>" - the one that quotes it first (mergeOrderItems) */ same?: string[][]; /** the same product or service under several ids (twinItems): the first `priced` of each group have a price in their program, the others none - those the reader does not see */ twins?: { items: string[]; priced: number }[]; costUsd: number; missing: string[]; failed?: string[] }

/** The generation model with reasoning on (one-off per business; OpenRouter, pinned to the model's maker). */
export function reasonedLlm(model: string, usage?: { usd: number }): Llm {
  return async (system, user, maxTokens = 8000) => {
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", signal: AbortSignal.timeout(300_000),
      headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, max_tokens: maxTokens + 12000, reasoning: { max_tokens: 12000 }, usage: { include: true }, provider: { order: ["anthropic"], allow_fallbacks: true }, messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
    });
    const j: any = await r.json();
    if (!r.ok) throw new Error(`OpenRouter ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
    if (usage && typeof j?.usage?.cost === "number") usage.usd += j.usage.cost;
    return String(j?.choices?.[0]?.message?.content || "");
  };
}

/** Offer items the catalogue leaves out - judged by a model (names differ in wording; code never matches text). */
async function missingFromCatalog(catalog: Catalog, offer: string[], llm: Llm): Promise<string[]> {
  if (!offer.length) return [];
  const j = firstJson(await llm("You compare two lists of a business's products and services. Output only JSON.",
    // Items with their inputs' options: a flavour or size offered as an option of an item is covered (Liliowa's
    // 12 cake flavours were flagged as missing products and sent the build round after nothing).
    `Catalogue (a program's items, with the options of their inputs):\n${catalog.items.map((i) => `- ${i.name}${(i.inputs || []).filter((x) => x.options?.length).map((x) => ` [${x.name}: ${x.options!.join(", ")}]`).join("")}${i.note ? ` - ${i.note.slice(0, 300)}` : ""}`).join("\n")}\n\nOffer items read from the same pages:\n${offer.map((n, k) => `${k}: ${n}`).join("\n")}\n\nWhich offer items have NO counterpart in the catalogue - neither an item (the same product or service under any name) nor one of an item's options, nor named in an item's note as a variant of it (e.g. a flavour)? {"missing": [numbers]}`, 2000));
  return (Array.isArray(j?.missing) ? j.missing : []).filter((k: unknown) => Number.isInteger(k) && offer[k as number]).map((k: number) => offer[k]);
}

/** Pages into parts of at most PART_CHARS, each with the business's rules pages (terms that apply to all). */
function partsOf(pages: { url: string; text: string }[], rules: Set<string>): { url: string; text: string }[][] {
  const shared = pages.filter((p) => rules.has(p.url)), own = pages.filter((p) => !rules.has(p.url));
  const base = shared.reduce((n, p) => n + p.text.length, 0);
  const parts: { url: string; text: string }[][] = [];
  let cur: typeof own = [], size = base;
  for (const p of own) {
    if (cur.length && size + p.text.length > PART_CHARS) { parts.push([...shared, ...cur]); cur = []; size = base; }
    cur.push(p); size += p.text.length;
  }
  if (cur.length || !parts.length) parts.push([...shared, ...cur]);
  return parts.slice(0, MAX_PARTS());
}

/** The business's quoting model, built once from its offer pages (and its extracted items for completeness). */
/**
 * How a build runs. `concurrency`: parts built at once (a part reads only the shared inputs of the parts finished
 * before it started). `prev`: a stored model - its parts built by the same builder from the same page text are kept,
 * so a build that lost a part is finished without building the others again. `onPart`: called as each part ends,
 * with the parts there are so far (the local build keeps them in a file: a stopped build lost three finished parts).
 * Sweet Home, 15 parts one after another with a 45-minute wait on each hung call: 13.4 h, one part lost (2026-11-24).
 */
export interface BuildOptions { concurrency?: number; /** the source's hash and kind, when it is not the pages' own (build-job.ts pricingSource) */ hash?: string; from?: "knowledge"; prev?: PricingBusiness | null; onPart?: (k: number, of: number, how: "built" | "kept" | "failed", soFar: PricingModel[]) => void }
async function each<T>(items: T[], at: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(at, items.length)) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

/** `terms`: the business's general terms that are not offer pages (build-job.ts termsPages) - in every part, as rules. */
export async function buildBusiness(tenantId: string, business: string, offerPages: { url: string; text: string }[], offerNames: string[], model = process.env.PRICING_MODEL || "anthropic/claude-opus-5.5", llms?: { gen: Llm; check: Llm }, terms: { url: string; text: string }[] = [], opts: BuildOptions = {}): Promise<PricingBusiness> {
  const usage = { usd: 0 };
  const llm = llms?.gen || reasonedLlm(model, usage);
  const hash = opts.hash ?? pagesHash(model, offerPages);
  // A terms page that is also one of the offer's pages (it has FAQ or service passages too) still goes in as terms,
  // under a key of its own: left out as "already there", aniatkaczyk_pl's booking terms were in one part only and
  // no rules part was built (2026-11-29).
  const extra = terms.map((t) => (offerPages.some((p) => p.url === t.url) ? { url: `${t.url}#terms`, text: t.text } : t));
  const pages = [...extra, ...offerPages];
  // Rules pages (terms, delivery, deposits, discounts that apply to every offer) go into every part.
  const { jevAsk } = await import("../llm/jev.js");
  // Asked 40 pages at a time (one request of 600 pages was refused: HTTP 400, and no rules page was found).
  const ruled: string[] = [];
  for (let from = 0; pages.length > 1 && from < pages.length; from += 40) {
    const batch = pages.slice(from, from + 40);
    const rj = await jevAsk({ pages: batch.map((p) => `${p.url} - ${p.text.slice(0, 300)}`) }, Object.fromEntries(batch.map((_, k) => [`r${k}`, { type: "noul" as const, instructions: `Is \`pages[${k}]\` about terms that apply to all of the business's offers (rental or order conditions, delivery, deposits, discounts, minimums) rather than particular products?` }])), 15000).catch(() => null);
    batch.forEach((p, k) => { if (((((rj as any)?.[`r${k}`]?.noul) as number) ?? 0) >= 0.5) ruled.push(p.url); });
  }
  const rules = new Set([...extra.map((p) => p.url), ...ruled]);
  const failed: string[] = [], at = opts.concurrency || 1;
  // The rules pages are in every part, so every part's program has the charges of the whole order (a delivery fee) -
  // and named them on its own: 15 of Sweet Home's 16 parts called it "delivery", one "dostawa", and with that part's
  // cakes the fee was counted twice (quoteBusiness keeps such a charge once BY ITS ID). So a business of several
  // parts gets a part of the rules pages alone, built first; its items are the order's items, and every other part is
  // told their ids. With a stored model, that first part is told the ids most of the stored parts already share.
  const rulePages = pages.filter((p) => rules.has(p.url)), productParts = partsOf(pages, rules);
  const rulesPart = rulePages.length > 0 && productParts.length > 1;
  const parts = rulesPart ? [rulePages, ...productParts] : productParts;
  const stored = (part: { url: string; text: string }[]) => opts.prev?.parts.filter((x) => x.model === model && x.source === sourceOf(part)) || [];
  const slots: (PricingModel | null)[] = parts.map(() => null);
  const sharedBut = (k: number) => slots.flatMap((b, j) => (b && j !== k ? b.catalog.shared || [] : []));
  // `soFar`: every part there is now - the caller may keep them, so a build that stops loses nothing it finished.
  const done = (k: number, pm: PricingModel | null, how: "built" | "kept" | "failed") => { slots[k] = pm; opts.onPart?.(k, parts.length, how, slots.filter((x): x is PricingModel => !!x)); };
  const make = (k: number, order: OrderItem[], rounds: number, missing: string[] = []) => build(business, parts[k], llm, llm, model, rounds, missing, sharedBut(k), order).then((pm) => ({ ...pm, order: order.map((x) => x.id) }));
  const lost = (e: unknown) => { failed.push((e as Error).message.slice(0, 200)); console.warn(`[pricing] ${tenantId}: a part failed - ${(e as Error).message}`); return null; };
  let order: OrderItem[] = [];
  if (rulesPart) {
    const kept = stored(parts[0])[0];
    if (kept) done(0, kept, "kept");
    else {
      const prev = opts.prev?.parts || [], seen = new Map<string, { n: number; name: string }>();
      for (const part of prev) for (const id of new Set(part.catalog.items.map((i) => i.id))) seen.set(id, { n: (seen.get(id)?.n || 0) + 1, name: part.catalog.items.find((i) => i.id === id)!.name });
      const common = [...seen].filter(([, v]) => v.n >= 2 && v.n > prev.length / 2).map(([id, v]) => ({ id, name: v.name }));
      const pm = await make(0, common, 2).catch(lost);
      done(0, pm && { ...pm, order: [] }, pm ? "built" : "failed");
    }
    // Only what the rules part itself marks as the order's: its pages may carry products too (aniatkaczyk_pl's had
    // her courses and vouchers - all ten of its items were told to every part as "items of the whole order").
    order = (slots[0]?.catalog.items || []).filter((i) => i.order === true).map((i) => ({ id: i.id, name: i.name }));
  }
  // A stored part is kept when it was built from the same text to use the same order items - or, built before they
  // were recorded, has every one of them in its catalogue.
  const fits = (x: PricingModel) => (x.order ? x.order.length === order.length && order.every((o) => x.order!.includes(o.id)) : order.every((o) => x.catalog.items.some((i) => i.id === o.id)));
  for (let k = rulesPart ? 1 : 0; k < parts.length; k++) { const kept = stored(parts[k]).find(fits); if (kept) done(k, kept, "kept"); }
  await each(parts.map((_, k) => k).filter((k) => !slots[k] && !(rulesPart && k === 0)), at, async (k) => {
    const pm = await make(k, order, 2).catch(lost);
    done(k, pm, pm ? "built" : "failed");
  });
  const items = () => slots.flatMap((p) => p?.catalog.items || []);
  // Completeness: offer items no part covers, judged by a cheaper model; those parts are rebuilt once with the gap named.
  const cheap = llms?.check || reasonedLlm(process.env.PRICING_CHECK_MODEL || "anthropic/claude-sonnet-5.5", usage);
  const all: Catalog = { business, currency: "PLN", shared: [], items: items() };
  let missing = await missingFromCatalog(all, offerNames.slice(0, 300), cheap).catch(() => [] as string[]);
  if (missing.length) {
    await each(parts.map((_, k) => k).filter((k) => !!slots[k] && !(rulesPart && k === 0)), at, async (k) => {
      const again = await make(k, order, 1, missing).catch(() => null);
      if (again && again.catalog.items.length > slots[k]!.catalog.items.length && again.verified!.agreed >= slots[k]!.verified!.agreed) slots[k] = again;
    });
    missing = await missingFromCatalog({ ...all, items: items() }, offerNames.slice(0, 300), cheap).catch(() => missing);
  }
  const built = slots.filter((x): x is PricingModel => !!x);
  console.log(`[pricing] ${tenantId}: ${built.length} part(s), ${built.reduce((n, p) => n + p.catalog.items.length, 0)} items, checks ${built.reduce((n, p) => n + (p.verified?.agreed || 0), 0)}/${built.reduce((n, p) => n + (p.verified?.cases || 0), 0)}, missing ${missing.length}, $${usage.usd.toFixed(2)}`);
  const merged = await mergeOrderItems(built).catch(() => undefined);
  const pb: PricingBusiness = { tenantId, ...(opts.from ? { from: opts.from } : {}), ...(merged ? { same: merged } : {}), hash, builtAt: new Date().toISOString(), model, parts: built, costUsd: usage.usd, missing, failed };
  const twins = await twinItems(pb, cheap).catch(() => undefined);
  return { ...pb, ...(twins ? { twins } : {}), costUsd: usage.usd };
}

/**
 * Which part quotes an item that several parts have: the first one whose program gives it an amount or asks for
 * what its price needs (asked with no inputs, once per loaded model), else the first that has it. Sweet Home's
 * category lists (a cake's name, symbol and weight, no price) were one part and its product pages others; the list
 * part came first, so 374 of 1,013 items were "on request" though another part had their price per kg (2026-11-23).
 */
const owners = new WeakMap<PricingBusiness, Promise<Map<string, number>>>();
export function ownersOf(pb: PricingBusiness): Promise<Map<string, number>> {
  let p = owners.get(pb);
  if (!p) owners.set(pb, (p = (async () => {
    const where = new Map<string, number[]>();
    pb.parts.forEach((part, k) => { for (const i of part.catalog.items || []) { const ks = where.get(i.id) || []; if (!ks.includes(k)) ks.push(k); where.set(i.id, ks); } });
    const owner = new Map([...where].map(([id, ks]) => [id, ks[0]] as const));
    const shared = [...where].filter(([, ks]) => ks.length > 1);
    if (!shared.length) return owner;
    const PRICES = new Set(["price", "range", "needs", "included"]);
    const gives = new Map<number, Set<string>>();
    await Promise.all([...new Set(shared.flatMap(([, ks]) => ks))].map(async (k) => {
      const ids = shared.filter(([, ks]) => ks.includes(k)).map(([id]) => id);
      const q = (await run(pb.parts[k].code, "quote", { context: {}, lines: ids.map((item) => ({ item, inputs: {} })) }, 3000).catch(() => null)) as Quote | null;
      gives.set(k, new Set((q?.lines || []).filter((l) => PRICES.has(l.status)).map((l) => l.item)));
    }));
    for (const [id, ks] of shared) owner.set(id, ks.find((k) => gives.get(k)?.has(id)) ?? ks[0]);
    return owner;
  })()));
  return p;
}

/**
 * The one step that makes separately built parts one model: which of their order items are the same thing.
 *
 * Parts are generated on their own, so each names the order's charges itself - "delivery" / "dostawa", "Dojazd do
 * klientki" / "Dojazd na terenie Warszawy" - and each adds its own to a quote: a fee counted twice (sweet_home_pl
 * 229 zł for 209,50; angelikasolecka_pl 500 zł for 400). Three layers answered that one at a time (shared ids told to
 * later parts, lines that read alike dropped, Jev asked while quoting); this reads it once, when the model is built:
 * - the candidates are the items a part marks `order` (the contract: every line quote() adds itself is one);
 * - the same id is the same item; another id is Jev's reading against one member of each class so far (SAME_MIN);
 * - in a class, the member whose program gives it an amount with nothing asked comes first: it is the one quoted and
 *   the one the reader sees.
 * undefined when Jev did not answer (the model then quotes as models without it: sameCharge while quoting).
 */
export async function mergeOrderItems(parts: PricingModel[]): Promise<string[][] | undefined> {
  const members = parts.flatMap((p, k) => (p.catalog.items || []).filter((i) => i.order === true).map((i) => ({ k, i })));
  if (members.length < 2) return [];
  const text = (m: { i: CatalogItem }) => `${m.i.name}${m.i.note ? ` - ${String(m.i.note).slice(0, 300)}` : ""}`;
  const classes: (typeof members)[] = [];
  const { jevAsk } = await import("../llm/jev.js");
  for (const m of members) {
    let c = classes.find((cl) => cl.some((x) => x.i.id === m.i.id));
    if (!c && classes.length) {
      // Read both ways and averaged: one way alone gave 0.56 and 0.84 for the same pair.
      const q = (n: number) => ({ type: "noul" as const, instructions: SAME_CHARGE(n) });
      const [there, back] = await Promise.all([
        jevAsk({ added: text(m), others: classes.map((cl) => text(cl[0])) }, Object.fromEntries(classes.map((_, n) => [`s${n}`, q(n)])), 8000).catch(() => null),
        Promise.all(classes.map((cl) => jevAsk({ added: text(cl[0]), others: [text(m)] }, { s0: q(0) }, 8000).catch(() => null))),
      ]);
      if (!there || back.some((x) => !x)) return undefined;
      const p = (x: any, key: string) => ((x?.[key]?.noul as number) ?? 0);
      const best = classes.map((_, n) => (p(there, `s${n}`) + p(back[n], "s0")) / 2).reduce((bst, v, n, all) => (v >= SAME_MIN && v > (bst < 0 ? 0 : all[bst]) ? n : bst), -1);
      c = best >= 0 ? classes[best] : undefined;
    }
    if (c) { if (!c.some((x) => x.k === m.k && x.i.id === m.i.id)) c.push(m); } else classes.push([m]);
  }
  const GIVES = new Set(["price", "range", "needs", "included"]);
  const out: string[][] = [];
  for (const cl of classes.filter((c) => c.length > 1)) {
    const gives = await Promise.all(cl.map(async (m) => { const q = (await run(parts[m.k].code, "quote", { context: {}, lines: [{ item: m.i.id, inputs: {} }] }, 2000).catch(() => null)) as Quote | null; return !!q?.lines?.some((l) => l.item === m.i.id && GIVES.has(l.status)); }));
    out.push([...cl.filter((_, n) => gives[n]), ...cl.filter((_, n) => !gives[n])].map((m) => `${m.k}:${m.i.id}`));
  }
  return out;
}
// Merging hides an item from the reader, so it takes more than "likelier than not", read both ways and averaged (one
// way alone gave 0.56 and 0.84 for one pair). Not tuned further: Jev's score for a pair moves with what else is in
// the call, and angelikasolecka_pl's four "travel outside Warsaw / to an event, priced individually" items merge at
// any setting tried - which reads as right (2026-11-29).
const SAME_MIN = 0.65;
const SAME_CHARGE = (k: number) => `Are \`added\` and \`others[${k}]\` one and the same charge of this business under two names (for example the travel to the customer, the delivery, a deposit) - so that an order is charged it once, not once for each?`;

/**
 * The other step that makes separately built parts one model: which of their products and services are the same thing.
 *
 * Each part names what its pages offer on its own, so a service described on three pages is three items - and often
 * only one of them has the price: angelikasolecka_pl had "Facepainting" (price on request), "Malowanie twarzy" (from
 * 200 zł/h) and a third; aniatkaczyk_pl three bridal make-ups, one priced. The reader of a price question then took
 * another of them each time (10 different readings of one message in 10; 36 of 56 production quotes had three
 * different readings, 2026-12-04), and a reply said "no price for that" beside the priced twin.
 * One model call reads the catalogue as the reader sees it and groups the ids that are one thing (text -> structure);
 * code then asks each member's program for a price with nothing given: in a group with a priced member, the unpriced
 * ones are hidden from the reader (catalogFor); a group with no priced member keeps its first. Members that each have
 * a price all stay - two prices for one thing is what the site says. undefined when the model gave no usable answer; skipped over TWINS_MAX_ITEMS items.
 */
const TWINS_MAX_ITEMS = 600;
const TWINS = `Below are the items of ONE business's price catalogue. It was put together from several of the business's
pages, each read on its own, so the same product or service can be there more than once under different ids and names.
Group the ids that are one and the same thing a customer would ask for: the same service or product, for the same kind
of customer and the same occasion, in the same variant.
NOT the same thing (never group): different sizes, weights, models or variants; a package and a single service in it; a
trial and the main service; the same thing under another price list (for wedding guests / for other guests, for
companies / for private customers, another season or year); a charge of the whole order (delivery, travel, deposit).
When unsure, do not group.
Answer JSON only: {"groups": [["id", "id"], ...]} - groups of two or more ids, each id in at most one group; {"groups": []} when there are none.`;
export async function twinItems(pb: PricingBusiness, llm: Llm): Promise<PricingBusiness["twins"]> {
  const view = await catalogFor({ ...pb, twins: undefined });
  const items = view.items.filter((i) => !i.order);
  if (items.length < 2 || items.length > TWINS_MAX_ITEMS) return [];
  let j: any = null;
  try { j = firstJson(await llm(TWINS, items.map((i) => `${i.id} | ${i.name}${i.note ? ` | ${String(i.note).slice(0, 200)}` : ""}`).join("\n"), 4000)); } catch { return undefined; }
  if (!Array.isArray(j?.groups)) return undefined;
  const ids = new Set(items.map((i) => i.id)), used = new Set<string>();
  const groups: string[][] = [];
  for (const g of j.groups as unknown[]) {
    const own = Array.isArray(g) ? [...new Set(g.filter((id): id is string => typeof id === "string" && ids.has(id) && !used.has(id)))] : [];
    if (own.length < 2) continue;
    own.forEach((id) => used.add(id));
    groups.push(own);
  }
  const owner = await ownersOf(pb);
  const GIVES = new Set(["price", "range", "needs", "included"]);
  const out: NonNullable<PricingBusiness["twins"]> = [];
  for (const g of groups) {
    const gives = await Promise.all(g.map(async (id) => { const q = (await run(pb.parts[owner.get(id)!].code, "quote", { context: {}, lines: [{ item: id, inputs: {} }] }, 2000).catch(() => null)) as Quote | null; return !!q?.lines?.some((l) => l.item === id && GIVES.has(l.status)); }));
    out.push({ items: [...g.filter((_, n) => gives[n]), ...g.filter((_, n) => !gives[n])], priced: gives.filter(Boolean).length });
  }
  return out;
}

/** For each of `others`: is it the same charge as the added line `a`, under another name? Jev, remembered per pair of
 *  items for the loaded model; no answer = not the same (both stay). */
const sameMemo = new WeakMap<PricingBusiness, Map<string, boolean>>();
async function sameCharge(pb: PricingBusiness, a: QuoteLine, ka: number, others: { line: QuoteLine; part: number }[]): Promise<boolean[]> {
  let memo = sameMemo.get(pb);
  if (!memo) sameMemo.set(pb, (memo = new Map()));
  const item = (id: string, k: number) => pb.parts[k]?.catalog.items.find((i) => i.id === id);
  const text = (id: string, k: number) => `${item(id, k)?.name || id}${item(id, k)?.note ? ` - ${String(item(id, k)!.note).slice(0, 300)}` : ""}`;
  const key = (o: { line: QuoteLine; part: number }) => `${ka}:${a.item}=${o.part}:${o.line.item}`;
  const ask = others.filter((o) => !memo!.has(key(o)));
  if (ask.length) {
    const { jevAsk } = await import("../llm/jev.js");
    const ans = await jevAsk({ added: text(a.item, ka), others: ask.map((o) => text(o.line.item, o.part)) }, Object.fromEntries(ask.map((_, k) => [`s${k}`, { type: "noul" as const, instructions: SAME_CHARGE(k) }])), 8000).catch(() => null);
    if (ans) ask.forEach((o, k) => memo!.set(key(o), ((((ans as any)[`s${k}`]?.noul) as number) ?? 0) >= 0.5));
  }
  return others.map((o) => memo!.get(key(o)) === true);
}

/**
 * A quote over every part: each line goes to the part that quotes its item (ownersOf - an item found on two
 * pages is quoted once). Lines sharing a "need" are alternatives for one thing: only
 * the cheapest priced one counts in the total, the others are listed as alternatives (a make-up package and
 * the single services it replaces were added up: 6045 zł instead of 2545).
 */
export async function quoteBusiness(pb: PricingBusiness, request: Request): Promise<Quote> {
  const lines: QuoteLine[] = [], rules: string[] = [];
  // An advance on the order's own price (a deposit) is no cost of its own: never counted in the total (pelnyparkiet_pl's
  // 800 zł deposit came from one part beside the 5500 zł package of another - "Total: 6300 PLN"; dworekstaropolski_com's
  // 1500 zł made a 100-2000 zł ceremony 1600-3500 zł, 2026-12-06). The flag is the build's (GENERATE).
  const advance = new Set(pb.parts.flatMap((p) => p.catalog.items.filter((i) => i.advance).map((i) => i.id)));
  const owner = await ownersOf(pb);
  const added = new Map<QuoteLine, number>(); // the lines a part added itself -> that part
  // The same item asked for twice is two lines ("and one more of the same"): a program answers per item id, and the
  // two were read back as one - 209,50 zł for two cakes with delivery (399,50 zł), 3 of 3 reads (2026-11-30). Each
  // further occurrence of an item is quoted in a run of its own (`round`). Under ONE need the same item with the same
  // inputs is a second piece too (an option is not repeated) and gets a need of its own; with other inputs it is an
  // option of that need (a mixer "by the hour or by the day"), and under another need it stays that need's option.
  const nth = new Map<Request["lines"][number], number>(), count = new Map<string, number>(), seenAs = new Set<string>();
  request = { ...request, lines: request.lines.map((l) => {
    const n = count.get(l.item) || 0; count.set(l.item, n + 1);
    const key = JSON.stringify([l.need, l.item, l.inputs]);
    const line = seenAs.has(key) ? { ...l, need: `${l.need ?? ""}#${n}` } : l;
    seenAs.add(key); nth.set(line, n);
    return line;
  }) };
  const rounds = Math.max(1, ...count.values());
  for (let round = 0; round < rounds; round++) for (let k = 0; k < pb.parts.length; k++) {
    const mine = request.lines.filter((l) => owner.get(l.item) === k && nth.get(l) === round);
    if (!mine.length) continue;
    // A shared input given ON a line is that line's own value of it (one machine for 2 days, another for 1): the
    // lines that differ in it are quoted in runs of their own, each with its values in the context. With one shared
    // "hours" for the order the reader ADDED the two up - 72 h, and a 2-day compactor was priced for 3 days: 360 zł
    // for 240 zł, 4 of 4 reads (www_rentbud_pl, 2026-12-01).
    const sharedNames = new Set((pb.parts[k].catalog.shared || []).map((x) => x.name));
    const ownNames = (id: string) => new Set((pb.parts[k].catalog.items.find((i) => i.id === id)?.inputs || []).map((x) => x.name));
    const over = (l: Request["lines"][number]) => Object.fromEntries(Object.entries(l.inputs || {}).filter(([n]) => sharedNames.has(n) && !ownNames(l.item).has(n)));
    const runs = new Map<string, typeof mine>();
    for (const l of mine) { const key = JSON.stringify(Object.entries(over(l)).sort()); runs.set(key, [...(runs.get(key) || []), l]); }
    for (const own of runs.values()) {
    const mineOnly = over(own[0]);
    const q = (await run(pb.parts[k].code, "quote", { context: { ...request.context, ...mineOnly }, lines: own.map(({ item, inputs }) => ({ item, inputs: Object.fromEntries(Object.entries(inputs || {}).filter(([n]) => !(n in mineOnly))) })) }).catch((e) => ({ lines: own.map((l) => ({ item: l.item, status: "on_request", note: `could not compute: ${(e as Error).message.slice(0, 60)}` })) }))) as Quote;
    for (const l of q.lines || []) {
      const asked = own.find((x) => x.item === l.item);
      // A line a part adds itself (a charge made once per order: every part has the delivery fee from the terms) is
      // in the quote once - not next to the same item asked for, or added by another part. Sweet Home: a 190 zł cake
      // with delivery came to 229 zł, the 19,5 zł fee from the delivery line and again from the cake's part (2026-11-24).
      if (!asked && (round > 0 || lines.some((x) => x.item === l.item) || request.lines.some((x) => x.item === l.item))) continue;
      lines.push({ ...l, need: asked?.need });
      if (!asked) added.set(lines[lines.length - 1], k);
    }
    rules.push(...(q.rules || []));
    }
  }
  const partOf = (l: QuoteLine) => added.get(l) ?? owner.get(l.item) ?? -1;
  if (pb.same) {
    // The model knows which order items are one (mergeOrderItems, read once at the build): a line a part added itself
    // goes when the quote already has a line of its class - asked for, or added by an earlier part. Structure only.
    const cls = new Map(pb.same.flatMap((c, n) => c.map((key) => [key, n] as const)));
    const of = (l: QuoteLine) => cls.get(`${partOf(l)}:${l.item}`);
    for (const a of [...added.keys()]) if (of(a) !== undefined && lines.some((x) => x !== a && of(x) === of(a) && (!added.has(x) || lines.indexOf(x) < lines.indexOf(a)))) lines.splice(lines.indexOf(a), 1);
  } else {
  // Models built before the merge step (no `same`): the two layers below, the second a Jev call while quoting.
  // The same charge under another id: a part without the other parts' ids names it itself (Angelika Solecka's part
  // from her booking page has its own "Dojazd do klientki"). The reply's lines are one per name, status and amounts
  // (renderQuote); the total counted both - 300 zł + 100 zł travel came to 500 zł (2026-11-25). An added line that
  // reads the same as another line of the quote is dropped here, so the total is over the lines shown.
  const nameOf = (l: QuoteLine, k: number) => pb.parts[k]?.catalog.items.find((i) => i.id === l.item)?.name || l.item;
  const shown = (l: QuoteLine) => JSON.stringify([nameOf(l, added.get(l) ?? owner.get(l.item) ?? -1), l.status, l.amount, l.min, l.max]);
  for (const l of [...added.keys()]) if (lines.some((x) => x !== l && shown(x) === shown(l) && (!added.has(x) || lines.indexOf(x) < lines.indexOf(l)))) lines.splice(lines.indexOf(l), 1);
  // The same charge under another id AND another name: Angelika Solecka's make-up part adds "Dojazd do klientki" while
  // the reader asked for "Dojazd na terenie Warszawy" of the part built from her booking page - 300 + 100 + 100 = 500 zł
  // in 2 of 2 replies (2026-11-26). Whether two differently named lines are one charge is a reading (Jev, once per
  // pair of items and model): only for a line a part added itself, against the amount lines of other parts.
  const AMOUNT = new Set(["price", "range", "included"]);
  for (const a of [...added.keys()].filter((l) => AMOUNT.has(l.status))) {
    const others = lines.filter((x) => x !== a && AMOUNT.has(x.status) && partOf(x) !== partOf(a) && (!added.has(x) || lines.indexOf(x) < lines.indexOf(a)));
    if (others.length && (await sameCharge(pb, a, partOf(a), others.map((x) => ({ line: x, part: partOf(x) })))).some(Boolean)) lines.splice(lines.indexOf(a), 1);
  }
  }
  // An order's charge asked for as a line of its own that another line's amount already has. Parts are built apart:
  // one has the delivery as a choice of the product (a voucher "printed, sent to a parcel locker": 915,99 zł), another
  // as an order item (16,99 zł). The reader asked for both - 932,98 zł in 5 of 8 reads (aniatkaczyk_pl, 2026-12-03).
  // Structure only: the charge is an order item of its part, and the other part's program gives the product exactly
  // that much less with another option of one of its choices - the charge is in the amount, its line stays as "included".
  const itemOf = (l: QuoteLine) => pb.parts[partOf(l)]?.catalog.items.find((i) => i.id === l.item);
  for (const b of lines.filter((l) => l.status === "price" && l.amount! > 0 && !added.has(l) && !!(itemOf(l) as { order?: boolean } | undefined)?.order)) {
    for (const a of lines.filter((l) => l !== b && l.status === "price" && partOf(l) !== partOf(b))) {
      const given = request.lines.find((x) => x.item === a.item)?.inputs || {};
      const tries = (itemOf(a)?.inputs || []).filter((x) => x.type === "choice" && given[x.name] != null).flatMap((x) => (x.options || []).filter((o) => o !== given[x.name]).map((o) => ({ ...given, [x.name]: o })));
      const without = await Promise.all(tries.map(async (inputs) => ((await run(pb.parts[partOf(a)].code, "quote", { context: request.context, lines: [{ item: a.item, inputs }] }).catch(() => null)) as Quote | null)?.lines?.find((l) => l.item === a.item && l.status === "price")?.amount));
      if (!without.some((w) => w != null && Math.abs(a.amount! - w - b.amount!) < 0.005)) continue;
      b.note = `already counted in the amount of ${itemOf(a)?.name || a.item}`;
      b.status = "included"; delete b.amount;
      break;
    }
  }
  for (const l of request.lines) if (!lines.some((x) => x.item === l.item)) lines.push({ item: l.item, status: "not_offered", need: l.need });
  // One line per need in the total: the cheapest priced alternative (by its lower amount).
  const low = (l: QuoteLine) => (l.status === "price" ? l.amount! : l.status === "range" ? l.min! : Infinity);
  // The options the reader gave for one need are often one product under two catalogue entries (parts are built
  // apart: Rentbud's pipe freezer and Angelika's prom make-up are each in two parts) - two lines of 200 zł, shown as
  // "several options, no single total", so the reply had no total for 33 of 60 reads (2026-11-30). Within a need:
  // options that come to the same (status and amounts) are one, and an option with no amount goes when another
  // has one. What stays as options differs in what the customer pays.
  {
    const byNeed = new Map<string, QuoteLine[]>();
    for (const l of lines) if (l.need) byNeed.set(l.need, [...(byNeed.get(l.need) || []), l]);
    for (const g of byNeed.values()) {
      if (g.length < 2) continue;
      const priced = g.some((l) => low(l) < Infinity);
      const seen = new Set<string>();
      for (const l of g) {
        const key = JSON.stringify([l.status, l.amount, l.min, l.max]);
        if ((priced && (l.status === "on_request" || l.status === "not_offered")) || seen.has(key)) lines.splice(lines.indexOf(l), 1);
        else seen.add(key);
      }
    }
  }
  const groups = new Map<string, QuoteLine[]>();
  lines.forEach((l, k) => { const key = l.need || `#${k}`; groups.set(key, [...(groups.get(key) || []), l]); });
  // The total runs from the cheapest option of every need to the dearest: with options left open it is a range, not
  // the cheapest alone (Sosnowy Dwór's chat led with the 5-hour package) and not "no total" (the reply then added the
  // lines up itself).
  const high = (l: QuoteLine): number | null => (l.status === "price" ? l.amount! : l.max ?? null);
  const counted: { best: QuoteLine; top: number | null }[] = [];
  for (const g of groups.values()) {
    const priced = g.filter((l) => low(l) < Infinity).sort((a, b) => low(a) - low(b));
    if (priced[0] && !advance.has(priced[0].item)) counted.push({ best: priced[0], top: priced.some((l) => high(l) === null) ? null : Math.max(...priced.map((l) => high(l)!)) });
    if (g.length > 1) for (const l of g) if (l !== priced[0]) l.alternative = true;
  }
  const total = counted.length ? { min: counted.reduce((n, c) => n + low(c.best), 0), max: counted.some((c) => c.top === null) ? null : counted.reduce((n, c) => n + c.top!, 0) } : null;
  return { lines, total, rules };
}

/** The catalogue of all parts (what the reader maps a message onto). */
export const catalogOf = (pb: PricingBusiness): Catalog => ({ business: pb.parts[0]?.catalog.business || pb.tenantId, currency: pb.parts[0]?.catalog.currency || "PLN", shared: pb.parts.flatMap((p) => p.catalog.shared || []), items: pb.parts.flatMap((p) => p.catalog.items || []) });

/** The same with an item several parts have given once, as the part that quotes it describes it (its inputs). */
export async function catalogFor(pb: PricingBusiness): Promise<Catalog> {
  const owner = await ownersOf(pb), seen = new Set<string>();
  // Of the order items that are one thing (pb.same), the reader sees the first of the class only: shown two travel
  // items it asked for one in one run and the other in the next.
  const idOf = (key: string) => key.slice(key.indexOf(":") + 1);
  const hidden = new Set((pb.same || []).flatMap((c) => c.map(idOf).filter((id) => id !== idOf(c[0]))));
  // Of the products that are one thing (pb.twins): the ones without a price when another of the group has one; all but
  // the first when none has.
  for (const g of pb.twins || []) for (const id of g.items.slice(Math.max(1, g.priced))) hidden.add(id);
  const items = pb.parts.flatMap((p, k) => (p.catalog.items || []).filter((i) => owner.get(i.id) === k && !hidden.has(i.id) && !seen.has(i.id) && !!seen.add(i.id)));
  return { ...catalogOf(pb), items };
}

const KEY = (tenantId: string) => `tenants/${tenantId}/pricing.json`;
export async function savePricing(pb: PricingBusiness): Promise<void> {
  const { uploadToR2 } = await import("../storage/r2.js");
  // uploadToR2 reports a failure as false: ignored, a finished build was announced as saved and lost (a part of
  // Sweet Home's, 2026-11-24). Tried again, then an error.
  for (let k = 1; ; k++) {
    if (await uploadToR2(KEY(pb.tenantId), JSON.stringify(pb), "application/json")) return;
    if (k >= 4) throw new Error(`the quoting model of ${pb.tenantId} could not be stored`);
    await new Promise((r) => setTimeout(r, 5000 * k));
  }
}
/** The topics of the knowledge catalogue a quoting model is built from (build-job.ts pricingSource). */
export const SOURCE_TOPICS = new Set(["pricing", "services", "products", "howto", "policies"]);
/** What a model built from the knowledge was built from: the builder's name and the catalogue's passages of those topics. */
export function knowledgeHash(model: string, chunks: { catalogId: string; content: string; url?: string }[]): string {
  return createHash("sha1").update(`${model}\n${chunks.filter((c) => c.url && SOURCE_TOPICS.has(c.catalogId)).map((c) => `${c.catalogId}\n${c.url}\n${c.content}`).join("\n")}`).digest("hex");
}
/** What a quoting model was built from: the builder's name and the offer pages' text (build-job.ts skips an unchanged one). */
export function pagesHash(model: string, pages: { url: string; text: string }[]): string {
  return createHash("sha1").update(`${model}\n${pages.map((p) => `${p.url}\n${p.text}`).join("\n")}`).digest("hex");
}
/**
 * The business's quoting model when it was built from the offer pages its last scrape kept - null otherwise. A model
 * outlived its pages: a make-up artist's packages went from 2500 / 3500 zł to 3000 / 4200 zł, the site was read again,
 * and the chat kept quoting the model's old amounts as computed prices over the fresh price list (2026-11-15). A stale
 * model is not used until it is built again (build-job.ts, scripts/pricing-build-local.ts).
 */
export async function loadCurrentPricing(tenantId: string): Promise<PricingBusiness | null> {
  const pb = await loadPricing(tenantId);
  if (!pb?.parts.length) return pb;
  const { downloadFromR2 } = await import("../storage/r2.js");
  if (pb.from === "knowledge") {
    const cat: { chunks?: { catalogId: string; content: string; url?: string }[] } | null = await downloadFromR2(`tenants/${tenantId}/knowledge-catalog.json`).then((b) => (b ? JSON.parse(b.toString("utf-8")) : null)).catch(() => null);
    if (cat?.chunks && knowledgeHash(pb.model, cat.chunks) === pb.hash) return pb;
    console.log(`[pricing] ${tenantId}: the quoting model of ${pb.builtAt?.slice(0, 10)} was built from other knowledge than the bot has now - not used until rebuilt`);
    return null;
  }
  const pages: { url: string; text: string }[] = await downloadFromR2(`tenants/${tenantId}/offer-pages.json`).then((b) => (b ? JSON.parse(b.toString("utf-8")) : [])).catch(() => []);
  if (pagesHash(pb.model, pages) === pb.hash) return pb;
  console.log(`[pricing] ${tenantId}: the quoting model of ${pb.builtAt?.slice(0, 10)} was built from other pages than the last scrape kept - not used until rebuilt`);
  return null;
}
export async function loadPricing(tenantId: string): Promise<PricingBusiness | null> {
  const { downloadFromR2 } = await import("../storage/r2.js");
  return downloadFromR2(KEY(tenantId)).then((b) => (b ? JSON.parse(b.toString("utf-8")) : null)).catch(() => null);
}

/**
 * A conversation priced by a business's quoting model, as fact lines for a reply or an agent: the request
 * read in the model's terms (Haiku), its quantities counted by code, its program quotes it. null = nothing in its
 * catalogue was asked.
 */
const ALTERNATIVES_MAX = 4;
/** The quote as text for the reply, or null. */
export async function quoteText(pb: PricingBusiness, convo: string): Promise<string | null> {
  return (await quoteResult(pb, convo))?.text ?? null;
}

/**
 * An amount the business's program computed for the request - a line's item, or the request's total; under one reading
 * when a time is left open (`reading`: its letter, `readingText`: what it counts) - evidence for the reply's check.
 */
export interface QuoteFact { item: string; kind: "computed" | "listed"; reading?: string; readingText?: string; amounts: number[]; line: string }
export const TOTAL_ITEM = "the request's total";
/**
 * The quote for the reply: its text; whether it prices the whole request (every line that is not an alternative has a
 * price, or is included in another one - computed by the business's program, so the chat can give it, chat.ts); every
 * computed amount with its line; how many lines still need an input.
 */
export interface QuoteResult { text: string; covered: boolean; facts: QuoteFact[]; missing: number; /** every reading of the message this quote was chosen from, the quoted one first (the turn's debug record) */ reads?: Request[] }

/**
 * A read request priced: every period and conversion counted (src/pricing/quantity.ts) and the program run once per
 * reading - two when a period lacks a time ("Friday to Monday": at the start's time of day, and every day in full).
 */
export async function priceRequest(pb: PricingBusiness, request: Request, units: Record<string, TimeUnit> = {}): Promise<{ quotes: Quote[]; assumed: string[][] }> {
  const { sets, assumed } = countInputs([request.context, ...request.lines.map((l) => l.inputs)], (name) => units[name]);
  const quotes = await Promise.all(sets.map((recs) => quoteBusiness(pb, { context: recs[0], lines: request.lines.map((l, i) => ({ ...l, inputs: recs[i + 1] })) })));
  return { quotes, assumed };
}

const READING = ["A", "B", "C", "D"];
/** The quotes of one request (one per reading) as the reply's fact lines, with every amount the program computed. */
/** `own`: the quote is the business's own, shown next to its pages in a reply. A line its program has no amount for
 *  then says only that - not "price on request" with the program's reason: Sweet Home's program was built from the
 *  category lists and without the terms page, called every cake and the delivery "on request - the pages give no
 *  price", and the reply repeated that over the pages in the same prompt (95 zł/kg, delivery 19,5 zł - 2026-11-23). */
export function renderQuote(catalog: Catalog, quotes: Quote[], assumed: string[][] = [], own = false): QuoteResult {
  const q = quotes[0];
  const others = quotes.slice(1);
  const name = (id: string) => catalog.items.find((i) => i.id === id)?.name || id;
  const zl = (n: number) => `${Math.round(n * 100) / 100} ${catalog.currency || "PLN"}`;
  // An alternative that is not offered says nothing the customer needs (the need's other options cover it);
  // alternatives repeating another line's item, status and amounts are one line, and a need shows at most
  // ALTERNATIVES_MAX of them, cheapest first (Sweet Home listed "Tort weselny 2160 zł" again and again - the
  // repetition looped the agent until its output limit).
  const seen = new Set<string>();
  const perNeed = new Map<string, number>();
  const lowOf = (l: QuoteLine) => l.amount ?? l.min ?? Infinity;
  const ordered = [...q.lines].sort((a, b) => Number(!!a.alternative) - Number(!!b.alternative) || (a.alternative ? lowOf(a) - lowOf(b) : 0));
  const kept = ordered.filter((l) => !(l.alternative && l.status === "not_offered")).filter((l) => {
    const key = JSON.stringify([name(l.item), l.status, l.amount, l.min, l.max, l.need]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (!l.alternative) return true;
    const n = (perNeed.get(l.need || "") || 0) + 1;
    perNeed.set(l.need || "", n);
    return n <= ALTERNATIVES_MAX;
  });
  // A need with several options (a hall's full wedding vs the shorter "until midnight" package): the options are
  // given as equals and no total is made of the cheapest - Sosnowy Dwór's chat led with the 5-hour package's
  // 15 110 zl for "a wedding for 85" (2026-11-04 eval; the wedding itself is 18 085 zl).
  const several = new Set(kept.filter((l) => l.alternative).map((l) => l.need || ""));
  const tag = (l: QuoteLine) => (several.has(l.need || "") ? (l.alternative ? " (another option for the same thing)" : " (one option)") : "");
  const isAdvance = (id: string) => catalog.items.some((i) => i.id === id && i.advance);
  const priceOf = (l: QuoteLine) => l.status === "price" && isAdvance(l.item) ? `${zl(l.amount!)} - paid first as an advance on the price of what is ordered and counted into it: no extra cost, in no total` : l.status === "price" ? `${zl(l.amount!)} for this request, final (its note shows how it is worked out - add nothing from the note)` : l.status === "range" ? `${zl(l.min!)}${l.max != null ? ` - ${zl(l.max)}` : " or more"}` : l.status === "needs" ? `needs: ${(l.needs || []).join(", ")} (ask the customer)` : l.status === "on_request" ? (own ? "no amount computed here - its price only as our information above states it" : "price on request") : l.status === "included" ? "included in another item's price" : "not in our offer";
  // The same line under the other readings: the same item for the same need - whichever option is the cheapest there (a
  // daily rate under one reading, the weekend package under the other, review 2026-11-05).
  const twin = (o: Quote, l: QuoteLine) => o.lines.find((x) => x.item === l.item && x.need === l.need);
  const same = (a?: QuoteLine, b?: QuoteLine) => !!a && !!b && a.status === b.status && a.amount === b.amount && a.min === b.min && a.max === b.max;
  const amountsOf = (l?: QuoteLine) => (l ? [l.amount, l.min, l.max].filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : []);
  // What each reading assumes, for the check's pairing ("3 doby" is reading A's 72 h, not B's 96 h).
  const readingOf = (k: number) => ({ reading: READING[k], readingText: (assumed[k] || []).join("; ") });
  const facts: QuoteFact[] = [];
  const lines = kept.map((l) => {
    const alts = others.map((o) => twin(o, l));
    const split = alts.length > 0 && !alts.every((x) => same(x, l));
    // Each reading with its own note (the note says what that reading's amount counts: 72 h vs 96 h).
    const noteOf = (x: QuoteLine) => (x.note && !(own && x.status === "on_request") ? ` (${x.note})` : "");
    const body = split ? [l, ...alts].map((x, k) => `${READING[k]}: ${x ? `${priceOf(x)}${noteOf(x)}` : "not priced"}`).join("; ") : `${priceOf(l)}${noteOf(l)}`;
    const line = `- ${name(l.item)}${tag(l)}: ${body}`;
    // One fact per reading when they differ: an amount is paired with the reading it is stated for.
    if (split) [l, ...alts].forEach((x, k) => { const a = amountsOf(x); if (a.length) facts.push({ item: name(l.item), kind: "computed", ...readingOf(k), amounts: a, line }); });
    else if (amountsOf(l).length) facts.push({ item: name(l.item), kind: "computed", amounts: amountsOf(l), line });
    return line;
  });
  // "Everything in the note included" (2026-11, against adding a note's 2 extra hours to an amount that had them) made
  // a note's mere mention part of the price: Rentbud's "Transport needs at least an estate car" was answered as
  // "transport is already in these amounts" in 3 of 5 replies (2026-11-26).
  lines.unshift("Each amount is final for its line. A note may also mention things the amount does not contain (how to transport it, a deposit): only what the note counts into the amount is in it.");
  // What code counted from the customer's words: both readings when a time is left open (the reply gives both).
  if (quotes.length > 1) lines.splice(1, 0, `Something the customer said leaves two readings open (a time, or a range of a quantity), so every amount is computed for both - give both: ${assumed.map((a, k) => `${READING[k]} = ${a.join("; ")}`).join("; ")}.`);
  else if (assumed[0]?.length) lines.splice(1, 0, `Counted from the customer's words: ${assumed[0].join("; ")}.`);
  const main = q.lines.filter((l) => !l.alternative);
  // Not when a line is "included in another item's price" while options are open: the item that includes it may be
  // the option not taken. A bride's single service (700 zł) was added to bridesmaids' make-up "included" in a
  // package nobody chose - "700 - 3160 zł" for 1400 zł, and the reply followed it (3 of 3 on production, 2026-11-30;
  // with no total the reply worked the single services out itself).
  if (several.size && quotes.length === 1 && q.total && q.total.max != null && !q.lines.some((l) => l.status === "included")) {
    const open = main.filter((l) => l.status !== "price" && l.status !== "range" && l.status !== "included");
    const line = `${open.length ? `Total of the priced lines only (without ${open.map((l) => name(l.item)).join(", ")})` : "Total"}: ${zl(q.total.min)} - ${zl(q.total.max)}, depending on which of the options above the customer chooses - give the options as they are and this range, no single total.`;
    lines.push(line);
    facts.push({ item: TOTAL_ITEM, kind: "computed", amounts: [...new Set([q.total.min, q.total.max])], line });
  } else if (several.size) lines.push("No single total: some things asked have several options above - give the options as they are and let the customer choose (or ask which one they mean).");
  else if (q.total) {
    // Over the priced lines only when a line has no price: said so, with the lines it leaves out (a partial total read as
    // the whole order's).
    const open = main.filter((l) => l.status !== "price" && l.status !== "range" && l.status !== "included");
    const totals = quotes.map((x) => x.total);
    const tt = (t?: Quote["total"]) => (t ? `${zl(t.min)}${t.max != null && t.max !== t.min ? ` - ${zl(t.max)}` : ""}` : "not priced");
    const body = totals.length > 1 && totals.some((t) => t?.min !== q.total!.min || t?.max !== q.total!.max) ? totals.map((t, k) => `${READING[k]}: ${tt(t)}`).join("; ") : tt(q.total);
    const line = open.length ? `Total of the priced lines only (without ${open.map((l) => name(l.item)).join(", ")}): ${body}` : `Total: ${body}`;
    // The priced lines come to nothing (a free pickup next to a cake with no amount here): no total at all - "Total
    // of the priced lines only: 0 PLN" was given to the customer as the order's cost, 0 zł (Sweet Home, 2026-12-02).
    const nothing = open.length > 0 && quotes.every((x) => !x.total || (!x.total.min && !x.total.max));
    if (nothing) { lines.push(`No total: ${open.map((l) => name(l.item)).join(", ")} ${open.length > 1 ? "have" : "has"} no amount computed here.`); return { text: lines.join("\n"), covered: false, facts, missing: main.filter((l) => l.status === "needs").length }; }
    lines.push(line);
    const amountsIn = (t?: Quote["total"]) => [...new Set((t ? [t.min, t.max] : []).filter((x): x is number => typeof x === "number" && Number.isFinite(x)))];
    if (totals.length > 1 && totals.some((t) => t?.min !== q.total!.min || t?.max !== q.total!.max)) totals.forEach((t, k) => { if (amountsIn(t).length) facts.push({ item: TOTAL_ITEM, kind: "computed", ...readingOf(k), amounts: amountsIn(t), line }); });
    else facts.push({ item: TOTAL_ITEM, kind: "computed", amounts: amountsIn(q.total), line });
  }
  const covered = main.some((l) => l.status === "price") && main.every((l) => l.status === "price" || l.status === "included");
  return { text: lines.join("\n"), covered, facts, missing: main.filter((l) => l.status === "needs").length };
}

/**
 * Which of the catalogue's inputs are a length of time, and the unit their value is in (text -> structure: one Jev call
 * on the catalogue alone, once per built model): a period the customer gives is counted in it (src/pricing/quantity.ts).
 * The reader itself named the unit before and took a rental's daily price for its input's unit: Rentbud's "hours" read
 * as 3 days in 1 of 2 smoke runs (3 h priced = 72 zł). {} when it could not be asked (a period is then left out and the
 * program asks for the duration): asked again after UNITS_RETRY_MS; a decision after UNITS_KEEP_MS.
 */
const UNIT_OF: Record<"none" | TimeUnit, string> = {
  none: "Not a length of time (a count of things, an amount, an area, a distance, a number of people)",
  hour: "A length of time in hours", day: "A length of time in days of 24 hours", calendar_day: "A number of calendar days",
  night: "A number of nights", week: "A length of time in weeks",
};
const UNITS_MIN = 0.5;
const UNITS_RETRY_MS = 10 * 60_000;
// A decision is asked again after this long (a slip is not kept until the process restarts - review 2026-11-05).
const UNITS_KEEP_MS = 6 * 3600_000;
// Over jevAsk's 2-6 s hedging window: a batch of up to 60 questions is sent once, not five times (src/llm/jev.ts).
const UNITS_JEV_MS = 8000;
const unitsMemo = new Map<string, { at: number; p: Promise<Record<string, TimeUnit> | null> }>();
export function durationUnits(pb: PricingBusiness, catalog: Catalog): Promise<Record<string, TimeUnit>> {
  const key = `${pb.tenantId}\n${pb.hash}\n${pb.builtAt}`;
  let hit = unitsMemo.get(key);
  if (!hit || Date.now() - hit.at > UNITS_RETRY_MS) {
    const seen = new Set<string>();
    const specs = [...catalog.shared, ...catalog.items.flatMap((i) => i.inputs || [])].filter((x) => x?.name && x.type === "number" && !seen.has(x.name) && seen.add(x.name)).slice(0, 60);
    // Each question names its input: asked by index alone ("inputs[7]"), Jev answered for the neighbouring input (Angelika's
    // "girls" read as hours, next to "hours"; Dworek's "quantity" next to "event_hours" - review 2026-11-05). Named: girls,
    // quantity none 1.00; hours, duration_hours, event_hours hour 0.99-1.00; nights night 0.90 (probe 2026-11-05).
    const p = !specs.length ? Promise.resolve({}) : import("../llm/jev.js").then(async ({ jevAsk }) => {
      const a = await jevAsk({ inputs: specs.map((x) => `${x.name}${x.unit ? ` (${x.unit})` : ""}: ${x.meaning}`) },
        Object.fromEntries(specs.map((x, k) => [`u${k}`, { type: "choice" as const, instructions: `Input "${x.name}" (\`inputs[${k}]\`) of a business's quoting program: what is its value?`, criteria: UNIT_OF }])), UNITS_JEV_MS).catch(() => null);
      if (!a) return null;
      return Object.fromEntries(specs.flatMap((x, k) => {
        const c = a[`u${k}`] as { choice?: string; probabilities?: Record<string, number> } | undefined;
        return c?.choice && c.choice !== "none" && c.choice in UNIT_OF && (c.probabilities?.[c.choice] ?? 0) >= UNITS_MIN ? [[x.name, c.choice as TimeUnit]] : [];
      })) as Record<string, TimeUnit>;
    });
    hit = { at: Date.now(), p };
    // A decision is kept for UNITS_KEEP_MS; one that could not be asked only until UNITS_RETRY_MS.
    p.then((u) => { if (u) hit!.at = Date.now() + UNITS_KEEP_MS - UNITS_RETRY_MS; }, () => {});
    if (unitsMemo.size > 500) unitsMemo.clear();
    unitsMemo.set(key, hit);
  }
  return hit.p.then((u) => u || {}, () => ({}));
}

/**
 * The conversation priced by the business's program (see QuoteResult). `notes`: what the business's own items say about
 * the things asked for (src/llm/chat.ts: the matched offer items) - read once more with them when a line still needs
 * an input: the catalogue does not carry an item's conversion ("1 l = 4 portions") and the customer gives the quantity in
 * its terms ("for 8 people").
 */
export async function quoteResult(pb: PricingBusiness, convo: string, opts: { notes?: () => Promise<string[]>; own?: boolean } = {}): Promise<QuoteResult | null> {
  const catalog = await catalogFor(pb);
  const { OpenRouterProvider } = await import("../llm/openrouter-provider.js");
  const or = new OpenRouterProvider({ model: "anthropic/claude-haiku-5.5", maxTokens: 1500, temperature: 0 });
  // The shared inputs of the part that quotes each item (ownersOf; it was the last part that has the item).
  const owner = await ownersOf(pb);
  const partShared = new Map([...owner].map(([id, k]) => [id, new Set((pb.parts[k].catalog.shared || []).map((x) => x.name))] as const));
  // The catalogue opens every read of this business unchanged: sent as a block of its own, marked for the provider's
  // cache (a repeat within 5 minutes is billed at a tenth; Romax's view is ~234k characters on every price question).
  const llm: Llm = async (sys, user, max = 1500, stable = 0) => (await or.chat([{ role: "system", content: sys }, { role: "user", content: stable > 0 && stable < user.length ? [{ type: "text", text: user.slice(0, stable), cache_control: { type: "ephemeral" } }, { type: "text", text: user.slice(stable) }] : user }], { maxTokens: max })).content;
  const today = todayLine();
  const unitsP = durationUnits(pb, catalog);
  const once = async (notes?: string[]) => {
    // Read QUOTE_READS times at once, the most central reading taken (centralRequest).
    const reads = (await Promise.all(Array.from({ length: QUOTE_READS() }, () => read(convo, catalog, llm, partShared, { today, notes }).catch(() => null)))).filter((x): x is Request => !!x);
    if (!reads.length) throw new Error("the request could not be read");
    const read1 = centralRequest(reads);
    // Nothing item by item, but a package: the package is the request.
    const request: Request = read1.lines.length || !read1.ways?.length ? read1 : { context: read1.context, lines: read1.ways[0].lines, ways: read1.ways.slice(1) };
    if (!request.lines.length) return null;
    const { quotes, assumed } = await priceRequest(pb, request, await unitsP);
    // Names for every item a line may carry: a part can add an item the reader's view leaves out (one of a merged
    // class) - its line then showed the bare id ("dojazd_poza_warszawe: no amount", 2026-11-29).
    const names = { ...catalog, items: [...catalog.items, ...catalogOf(pb).items] };
    const r = renderQuote(names, quotes, assumed, !!opts.own);
    r.reads = [read1, ...reads.filter((x) => x !== read1)];
    // Each other way is a request of its own: its lines never meet the first way's in one program run (a package
    // there made the single services beside it "included", and the total mixed the two - 700 zł for 1400 zł).
    const others = await Promise.all((request.ways || []).map(async (w) => { const p = await priceRequest(pb, { context: request.context, lines: w.lines }, await unitsP); return { what: w.what, r: renderQuote(names, p.quotes, p.assumed, !!opts.own) }; }));
    if (others.length) {
      const LETTER = ["B", "C", "D"];
      r.text = [`WAY A - item by item:\n${r.text}`, ...others.map((o, k) => `WAY ${LETTER[k]} - ${o.what || "another way"}:\n${o.r.text}`), "These are complete alternative ways to cover the same request: give each with its own total, say which comes out cheaper when both have one, and never add lines of different ways together."].join("\n\n");
      r.facts.push(...others.flatMap((o, k) => o.r.facts.map((f) => ({ ...f, reading: f.reading ? `${LETTER[k]}/${f.reading}` : `way ${LETTER[k]}`, readingText: [o.what, f.readingText].filter(Boolean).join("; ") }))));
    }
    // What was asked for and has no item: said with the quote, so its total is not read as the whole request's
    // ("make-up and a hybrid manicure - how much together?" got "Total: 300 zł", the manicure gone without a word).
    // No statement that the business does not offer it: only that the price list has no item for it.
    if (request.unlisted?.length) r.text += `\nAlso asked for, with no item in our price list: ${request.unlisted.join("; ")}. The amounts above do not cover ${request.unlisted.length > 1 ? "them" : "it"} - say so next to the total, and what our information says about ${request.unlisted.length > 1 ? "them" : "it"}, if anything (no item in the price list is not "we do not offer it").`;
    return { r, request, quotes };
  };
  const first = await once();
  // Read once more with the items' own words only when a line is left needing one of its item's own quantities (what an
  // item's conversion can give - not a date, a choice or the number of guests: any open line cost a serial second read
  // of up to ~40k catalogue characters), and taken only when it keeps every item of the first read and leaves fewer open
  // (a re-read that dropped the open line passed as "covered" - review 2026-11-05).
  const own = (item: string) => new Set((catalog.items.find((i) => i.id === item)?.inputs || []).filter((x) => x.type === "number").map((x) => x.name));
  const fillable = !!first && first.quotes[0].lines.some((l) => !l.alternative && l.status === "needs" && (l.needs || []).some((n) => own(l.item).has(n)));
  if (first && fillable && opts.notes) {
    const notes = (await opts.notes().catch(() => [] as string[])).filter(Boolean);
    if (notes.length) {
      const again = await once(notes).catch(() => null);
      const items = (rq: Request) => new Set(rq.lines.map((l) => l.item));
      if (again && again.r.missing < first.r.missing && [...items(first.request)].every((i) => items(again.request).has(i))) return again.r;
    }
  }
  return first?.r ?? null;
}
