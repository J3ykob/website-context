/**
 * "In chat" flows (executionMode "collect"): the assistant itself is the form.
 * The owner describes what to collect (e.g. an order: product, quantity,
 * delivery date and address, contact); the fields are derived from that once,
 * when the flow is created. In the conversation an LLM only extracts values
 * from what the customer wrote and phrases the next question; the code owns the
 * state: which required fields are missing, when to show the summary, and that
 * nothing is sent before the customer confirms it.
 */
import type { FlowDefinition, FlowInput } from "../context/types.js";
import { jevAsk } from "../llm/jev.js";

export type Llm = (system: string, user: string, maxTokens?: number) => Promise<string>;

/** When another business's bot started the inquiry (ecosystem referral). */
export interface CollectVia { tenantId: string; brand: string; sessionKey: string; projectId?: string }

export interface CollectSession {
  flowId: string;
  via?: CollectVia;
  values: Record<string, string>;
  stage: "collecting" | "confirming";
  transcript: string[];
  language?: string; // as named by the model from the customer's messages
  // Offer check (fields of type "select"): what was already queried per field, so
  // a customer who insists on something we could not find is not asked again.
  offerChecked?: Record<string, string>;
  // Required fields this order does not need, as the reading call judges from the customer's words (a self-pickup
  // needs no delivery address; one way of reaching them is enough) - not asked for (2026-11-04 eval: rentbud, kozielewicz).
  notNeeded?: string[];
  at: number;
}

export interface Inquiry {
  flowId: string;
  flowName: string;
  via?: CollectVia;
  // type: the field's kind (phone, email...) - the panel makes a phone or e-mail tappable without reading the value.
  fields: { label: string; value: string; type?: FlowInput["type"] }[];
  transcript: string[];
  at: string;
}

// No hand-over to the network from inside the form (removed 2026-11-04): whether an order is ours to take is decided
// once, before a form opens (src/network/coverage.ts in chat.ts); inside it the offer check only notes or suggests.
export type CollectResult =
  | { reply: string }
  | { reply: string; cancelled: true }
  | { reply: string; inquiry: Inquiry };

// Free-form questions the customer asks along the way are kept here for the team.
const NOTES: FlowInput = { name: "notes", label: "Uwagi / pytania klienta", type: "text", required: false, description: "Anything else the customer wants the team to know or answer." };

/** First JSON object in an LLM reply (models sometimes wrap it in prose or fences). */
export function parseJsonObject(raw: string): any | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

/** Fields to collect, derived once from the owner's description (at flow creation). */
export async function deriveFields(description: string, llm: Llm): Promise<FlowInput[]> {
  const raw = await llm(
    "You design a short chat form for a business. Output only JSON.",
    `A business wants its website assistant to collect this from a customer in the chat and send it to the business:

"""${description.slice(0, 2000)}"""

List the fields to collect as JSON: {"fields": [{"key": "snake_case_id", "label": "short label (1-4 words) in the same language as the description", "required": true, "from_offer": false, "hint": "what belongs in it"}]}.
"from_offer" is true when the value must be something this business itself offers (its products, services, packages, locations), false for the customer's own details (quantities, dates, address, name, contact).
Rules: at most 10 fields; follow the description; always include the customer's name and one way to contact them (phone or email, required) unless the description says otherwise; do not add fields the description does not need.`,
    800,
  );
  const j = parseJsonObject(raw);
  const list: any[] = Array.isArray(j?.fields) ? j.fields : [];
  const seen = new Set<string>();
  const fields: FlowInput[] = [];
  for (const f of list.slice(0, 10)) {
    const key = String(f?.key || "").trim().slice(0, 40);
    const label = String(f?.label || "").trim().slice(0, 80);
    if (!key || !label || seen.has(key) || key === NOTES.name) continue;
    seen.add(key);
    // "select": checked against the business's own offer during the chat.
    fields.push({ name: key, label, type: f?.from_offer === true ? "select" : "text", required: f?.required !== false, description: String(f?.hint || "").slice(0, 200) });
  }
  if (!fields.length) throw new Error("could not derive fields from the description");
  return fields;
}

export function startSession(flow: FlowDefinition, via?: CollectVia): CollectSession {
  return { flowId: flow.id, values: {}, stage: "collecting", transcript: [], at: Date.now(), ...(via ? { via } : {}) };
}

/** Required fields still empty (labels) - for callers driving the session. */
export function missingLabels(flow: FlowDefinition, s: CollectSession): string[] {
  return missingRequired(flow, s).map((f) => f.label);
}

const fieldsOf = (flow: FlowDefinition) => [...flow.requiredInputs, NOTES];
const missingRequired = (flow: FlowDefinition, s: CollectSession) => flow.requiredInputs.filter((f) => f.required && !(s.values[f.name] || "").trim() && !s.notNeeded?.includes(f.name));

// The summary shown for confirmation: labels in the customer's language (given
// by the model), values exactly as recorded - the model never rewrites them.
function summary(flow: FlowDefinition, s: CollectSession, labels: Record<string, unknown> = {}): string {
  return fieldsOf(flow)
    .filter((f) => (s.values[f.name] || "").trim())
    .map((f) => `• ${typeof labels[f.name] === "string" && (labels[f.name] as string).trim() ? (labels[f.name] as string).trim() : f.label}: ${s.values[f.name]}`)
    .join("\n");
}

// Writing systems other than Latin, by Unicode block. The answer model sometimes
// slips a Cyrillic or CJK word into a Polish reply ("Uтоżsамnij").
const SCRIPTS: [string, number, number][] = [
  ["Cyrillic", 0x0400, 0x04ff], ["Greek", 0x0370, 0x03ff], ["Hebrew", 0x0590, 0x05ff], ["Arabic", 0x0600, 0x06ff],
  ["Thai", 0x0e00, 0x0e7f], ["Kana", 0x3040, 0x30ff], ["CJK", 0x4e00, 0x9fff], ["Hangul", 0xac00, 0xd7af],
];
function scriptsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const ch of text) {
    const c = ch.codePointAt(0) || 0;
    for (const [name, lo, hi] of SCRIPTS) if (c >= lo && c <= hi) found.add(name);
  }
  return found;
}
/** Scripts in the reply that the customer's own message does not use. */
export function strayScripts(customer: string, reply: string): string[] {
  const own = scriptsIn(customer);
  return [...scriptsIn(reply)].filter((x) => !own.has(x));
}

type OfferVerdict = { status: "ok" } | { status: "several" | "not_offered"; options: string[]; missing: string[] } | { status: "not_seen"; missing: string[] };

/**
 * Is what the customer asked for in this business's offer? The same rule as
 * choices on a page: one clear match -> take it; several possible -> ask which;
 * not offered -> say so and suggest what is. Judged from the business's own
 * knowledge; when that knowledge says nothing about it (e.g. a catalog behind a
 * login), the customer's words are accepted as they are. Suggested names must
 * appear in the knowledge text itself, so nothing is invented.
 */
/** Today's date in Warsaw, for turning "tomorrow" into a date. */
// The next two weeks with their weekdays: the model counted "piątek" from a Saturday as that same
// Saturday; looking a date up is reliable where counting is not.
function nextDays(n = 14): string {
  // From noon of today's Warsaw date, in UTC: 24 h steps never skip or repeat a day across a DST change.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const noon = Date.parse(`${today}T12:00:00Z`);
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" });
  // Weeks run Monday to Sunday: said on a Sunday, "w przyszłym tygodniu" is the week starting tomorrow
  // (the reader often took the week after it). Each day says which week it is in.
  const dow = (new Date(noon).getUTCDay() + 6) % 7; // 0 = Monday
  const week = (i: number) => { const w = Math.floor((dow + i) / 7); return w === 0 ? "this week" : w === 1 ? "next week" : "the week after next"; };
  return Array.from({ length: n }, (_, i) => fmt.format(new Date(noon + i * 86_400_000)).replace(/\//g, ".") + ` (${[i === 0 ? "today" : i === 1 ? "tomorrow" : "", week(i)].filter(Boolean).join(", ")})`).join("; ");
}
function todayLine(): string {
  const d = new Date();
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", weekday: "long" }).format(d);
  return `${weekday}, ${date}`;
}

/**
 * When the customer clearly means one specific offer, its exact name as the business writes it (so the
 * summary and the owner's email name the real item). Accepted only if it appears word for word in the
 * business's own information; otherwise null and the customer's words stay.
 */
async function exactOfferName(value: string, passages: string[], llm: Llm): Promise<string | null> {
  const j = parseJsonObject(await llm(
    "You match a customer's request to a business's own offer and output only JSON.",
    `The business's own information (excerpts):
${passages.map((p, k) => `[${k + 1}] ${p}`).join("\n")}

The customer asked for: """${value}"""
Output {"name": "..."}: the name of the ONE specific product or service from the excerpts the customer clearly means, copied exactly as written there; "" if several could fit or none is clearly meant.`,
    120,
  ));
  const name = typeof j?.name === "string" ? j.name.trim() : "";
  if (!name || name.length > 120 || name.toLowerCase() === value.toLowerCase()) return null;
  return passages.some((p) => p.includes(name)) ? name : null;
}

/**
 * Whether what the customer asks for is part of this business's own offer, judging only by its own
 * information: Jev's distribution over offered / several / not_offered / unknown, null when it could not be asked.
 * Whether it is offered is a classification: Jev (stable across runs; the answer model flip-flopped).
 * message: the customer's own words, when `request` is one part of them (src/network/coverage.ts).
 * The kind, not the amount (2026-11-04): Bosta's six passages were all about its HydroBeton, yet "permeable concrete for
 * a driveway, 25 m², 2.5 m³" came out not_offered 0.44-0.53 (the small amount; the customer's "taką małą ilość" pushed it
 * to 0.58); asked about the kind with the customer's words, offered 0.95-1.00 - while photovoltaics at a solar-thermal
 * installer went from not_offered 0.60 to 0.77-0.90, and a venue's photographer, a formwork firm's concrete, a bathroom
 * salon's windows and a photographer's DJ stayed below offered 0.25 (probe, 13 parts).
 */
export async function offeredOdds(request: string, passages: string[], message?: string): Promise<Record<string, number> | null> {
  const asked = message ? `${request}\n(słowa klienta: "${message.slice(0, 1500)}")` : request;
  const a = await jevAsk({ business_information: passages, customer_request: asked }, { status: { type: "choice", instructions: "Judging only by `business_information` (excerpts from this business's own website), is what the customer asks for in `customer_request` - that kind of product or service, whatever the quantity, date or place - part of the business's offer?", criteria: {
    // A fee, a rule or a mention connected with it is not the offer: a venue's "Obsługa (np. foto, kamera) 120 zł" (a charge per
    // vendor) was read as its own photographer - by the old "ours" question in chain test W3, and by this one in the
    // 2026-11-04 coverage smoke ("usługa fotografa": offered 0.80).
    offered: "Yes: the excerpts show the business offers exactly this, or clearly this - not only a fee, a rule or a mention connected with it.",
    several: "The excerpts show several different offers that could be what the customer means, and it is unclear which one.",
    not_offered: "No: the excerpts show what the business offers in this area, and what was asked is not among it (a different kind of product or service).",
    unknown: "The excerpts do not say whether the business offers this.",
  } } }, 6000);
  // An answer without its distribution was not judged (the coverage read {} as "nothing shows it is offered").
  const p = (a?.status as any)?.probabilities;
  return p && typeof p === "object" && Object.keys(p).length ? (p as Record<string, number>) : null;
}

/**
 * The same as a verdict: "not_offered" / "several" when clear, "ok" otherwise, null when it could not be judged.
 * strict: "ok" only when it clearly is offered ("unclear" otherwise).
 */
export async function offeredHere(request: string, passages: string[], strict = false): Promise<"ok" | "several" | "not_offered" | "unclear" | null> {
  if (!passages.length) return strict ? "unclear" : "ok";
  const probs = await offeredOdds(request, passages);
  if (!probs) return null;
  // strict: "ok" only when the business clearly offers it (for starting an order form at all).
  if (strict) return (probs.offered ?? 0) >= 0.5 ? "ok" : (probs.not_offered ?? 0) >= 0.6 ? "not_offered" : "unclear";
  return (probs.not_offered ?? 0) >= 0.6 ? "not_offered" : (probs.several ?? 0) >= 0.5 ? "several" : "ok";
}

async function checkOffer(value: string, field: FlowInput, knowledge: (q: string) => string[] | Promise<string[]>, llm: Llm): Promise<OfferVerdict> {
  const passages = (await knowledge(value)).slice(0, 6);
  if (!passages.length) return { status: "ok" };
  // Acted on only when clear; otherwise accepted.
  const status = (await offeredHere(value, passages)) ?? "fallback";
  if (status === "ok") return { status: "ok" };
  // The concrete alternatives (or, without Jev, the whole judgment) by the model.
  const j = parseJsonObject(await llm(
    "You check a customer's request against a business's own information and output only JSON.",
    `The business's own information (excerpts from its website):
${passages.map((p, k) => `[${k + 1}] ${p}`).join("\n")}

The customer asked for (${field.label}): """${value}"""
${status === "fallback" ? "" : `It was judged: ${status === "several" ? "several different offers could be what they mean" : "not part of the offer"}.`}

Output {"status": "...", "missing": [...], "options": [...]}:
- "status": "offered" if the excerpts show the business offers what was asked; "several" if the excerpts list several different offers and it is unclear which one the customer means; "not_offered" if the excerpts list what the business offers in this area and (some of) what was asked is not among it; "unknown" if the excerpts do not say.
- "missing": for "not_offered", the requested items that are not in the offer.
- "options": for "several" or "not_offered", up to 5 concrete offers from the excerpts that serve the SAME need (the same kind of product or service the customer wants) - names of specific products, product lines, services or packages, each written exactly as in the excerpts. Something that only shares a word with the request (e.g. tiles in a "cement" style for someone who wants cement) is not the same need. Empty if nothing serves that need.`,
    400,
  ));
  const verdict = status === "fallback" ? j?.status : status;
  if (verdict !== "several" && verdict !== "not_offered") return { status: "ok" };
  const text = passages.join("\n").toLowerCase();
  const options = (Array.isArray(j?.options) ? j.options : [])
    .filter((o: unknown): o is string => typeof o === "string" && o.trim().length > 1 && text.includes(o.trim().toLowerCase()))
    .map((o: string) => o.trim().slice(0, 120))
    .slice(0, 5);
  const missing = (Array.isArray(j?.missing) ? j.missing : []).filter((m: unknown): m is string => typeof m === "string").slice(0, 5);
  if (!options.length) {
    // Nothing to offer instead. "several" without names is just unclear: accept.
    // "not offered": keep their words (the team confirms), but say so honestly.
    return verdict === "not_offered" ? { status: "not_seen", missing } : { status: "ok" };
  }
  return { status: verdict, options, missing };
}

/**
 * One customer message in an active session. Two model calls with separate
 * jobs: (1) read the message - which values it gives or corrects, and whether
 * it confirms / cancels; (2) write the reply about exactly what the code decided
 * (the missing fields, the summary, the thank-you), in the customer's language.
 * An existing value changes only on an explicit correction; a confirmation
 * never touches the values.
 */
function inquiryOf(flow: FlowDefinition, s: CollectSession, fields: FlowInput[]): Inquiry {
  return {
    flowId: flow.id,
    flowName: flow.name,
    ...(s.via ? { via: s.via } : {}),
    fields: fields.filter((f) => (s.values[f.name] || "").trim()).map((f) => ({ label: f.label, value: s.values[f.name], type: f.type })),
    transcript: s.transcript.slice(-30),
    at: new Date().toISOString(),
  };
}

/**
 * Jev: does the message only confirm the summary (when one was shown) or cancel the whole thing?
 * Taken only when Jev is sure (>= 0.8); "yes, but change…" and new details are "other".
 * null = read the message with the model.
 */
export async function quickAnswer(s: CollectSession, message: string, prior: string): Promise<"confirm" | "cancel" | "pause" | null> {
  const criteria: Record<string, string> = {
    cancel: "Wants to stop or cancel the whole order / request (e.g. 'cancel it', 'no thanks, forget it').",
    pause: "Wants to stop for now and maybe continue later, without cancelling (e.g. 'wait, I need to measure first', 'hold on', 'not yet').",
    other: "Anything else: gives, adds or corrects details, asks something, agrees but changes or adds something, or is unclear.",
  };
  if (s.stage === "confirming") criteria.confirm = "Confirms the summary shown as it is (e.g. 'yes', 'correct', 'send it', 'ok') without changing or adding anything.";
  const a = await jevAsk({ earlier_conversation: prior.slice(-1500), message: message.slice(0, 600) }, {
    act: { type: "choice", instructions: "A customer is placing an order or request in a chat with a business. What does the customer's new `message` do?", criteria },
  }, 3000).catch(() => null);
  const c = a?.act as { choice?: string; probabilities?: Record<string, number> } | undefined;
  if (!c?.choice || c.choice === "other" || (c.probabilities?.[c.choice] ?? 0) < 0.8) return null;
  return c.choice === "confirm" || c.choice === "cancel" || c.choice === "pause" ? c.choice : null;
}

/**
 * price: the order's price, computed by the chat from the conversation (its quoting model or its items' recipes, chat.ts
 * orderPrice) - asked next to the reading call of a message that is not only a confirmation or a cancellation, and given
 * when the summary is shown; `check` says what is wrong with the amounts a reply states (null = right).
 */
export type OrderPrice = () => Promise<{ text: string; check: (reply: string) => Promise<string | null> } | null>;

export async function collectTurn(flow: FlowDefinition, s: CollectSession, message: string, brand: string, llm: Llm, knowledge?: (q: string) => string[] | Promise<string[]>, questionAnswered: boolean | string = false, price?: OrderPrice): Promise<CollectResult> {
  s.at = Date.now();
  const fields = fieldsOf(flow);
  const prior = s.transcript.slice(-12).join("\n");
  s.transcript.push(`Customer: ${message.slice(0, 1000)}`);

  // "Yes, send it" / "cancel" / "wait": settled by one Jev question (no reading call needed then);
  // the reply is always the model's. Anything else (details, corrections, "yes but…") is read below.
  const quick = await quickAnswer(s, message, prior);
  // The order's price next to the reading call (this message may complete the order; its read takes 2-4 s): used only if
  // the summary is shown now - a confirmation or a cancellation asks for none.
  const pricing = !quick && price ? price().catch(() => null) : null;
  const read = quick ? ({ intent: quick, values: {} } as any) : parseJsonObject(await llm(
    `You read one customer message in an order / inquiry chat for the business ${brand || "(this business)"} and output only JSON.`,
    `Fields (key | label | hint):
${fields.map((f) => `${f.name} | ${f.label} | ${f.description || ""}`).join("\n")}

Today is ${todayLine()}. The coming days (look dates up here, don't count): ${nextDays()}.
Values collected so far: ${JSON.stringify(s.values)}
${s.stage === "confirming" ? "The customer was just shown a summary of these values and asked to confirm it." : ""}
Earlier conversation:
${prior || "(none)"}

The customer's new message: """${message.slice(0, 1000)}"""

The business's description of this form: """${flow.description.slice(0, 600)}"""
Required fields: ${flow.requiredInputs.filter((f) => f.required).map((f) => f.name).join(", ") || "none"}

Output {"language": "...", "switched": false, "intent": "...", "values": {...}, "question": "...", "not_needed": [...]}:
- "language": the language the customer writes their sentences in, named in English (e.g. "Polish", "English", "Ukrainian"). Ignore names of places, streets, people and products (a Polish street name in an English sentence is still English).${s.language ? `
- "switched": true only if in this message the customer clearly writes whole sentences in a language other than ${s.language}, the language of the conversation so far; otherwise false.` : ""}
- "intent": "confirm" (they confirm the summary / say it is correct), "cancel" (they want to stop the whole order or inquiry), "change" (they correct something already given), or "answer" (anything else: giving details, asking something).
- "values": ONLY the fields this new message gives or corrects, as {key: value}. The business's own name, brand or town (${brand || "this business"}) says who receives the order - it is never a value of the customer's (in "I want to order from ${brand || "X"}" it is not a place or a name). Take values only from the customer's words; never invent or complete them. A value goes only into a field that asks for that kind of detail: never an e-mail address into a phone field or a phone number into an e-mail field - a detail with no field of its kind goes into "notes". Keep their wording for products and quantities; give place names in their dictionary (nominative) form, not the case ending used in the sentence (e.g. "do Ząbek" -> "Ząbki"), and keep street and number. Other details and remarks for the team go into "notes". Dates and relative days ("jutro", "next Friday", "w sobotę") as a concrete calendar date with its weekday, in the customer's language (e.g. "piątek, 17.10.2026"), counted from today. Empty object if the message gives no values.
- "question": a question this new message asks the business (a price, availability, a term, whether something is possible), in the customer's words; "" if it asks none (details and remarks are not questions).
- "not_needed": keys of required fields this order does not need, judging by everything the customer has said: a field that does not apply to it (a delivery address when they collect it themselves), or a second way of reaching them when they already gave one (a phone number when they gave an e-mail, or the reverse) unless the business's description asks for both; [] otherwise.`,
    500,
  ));
  if (!read) throw new Error("collect: unparseable model reply");
  const intent = quick || (["confirm", "cancel", "change", "answer"].includes(read.intent) ? read.intent : "answer");
  if (!quick && Array.isArray(read.not_needed)) s.notNeeded = read.not_needed.filter((k: unknown) => typeof k === "string" && flow.requiredInputs.some((f) => f.name === k));
  // The conversation's language is set by the first message and changes only
  // when the customer clearly switches (a Polish address in an English message
  // is not a switch).
  if (typeof read.language === "string" && read.language.trim() && (!s.language || read.switched === true)) s.language = read.language.trim().slice(0, 30);
  const language = s.language || "the same language as the customer's latest message";
  if (intent !== "confirm" && intent !== "cancel" && read.values && typeof read.values === "object") {
    for (const f of fields) {
      const v = typeof read.values[f.name] === "string" ? read.values[f.name].trim().slice(0, 500) : "";
      if (!v) continue;
      if (f.name === NOTES.name) s.values.notes = s.values.notes ? `${s.values.notes}; ${v}` : v;
      // A value the new message states directly replaces the earlier one (an
      // address given after a wrongly inferred one); a confirmation changes nothing.
      else s.values[f.name] = v;
    }
  }
  // Offer fields just given (or corrected): check them against the offer.
  let offerAsk = "";  // needs the customer's choice before going on
  let offerNote = ""; // just said along with the next question
  if (knowledge && intent !== "confirm" && intent !== "cancel") {
    s.offerChecked = s.offerChecked || {};
    for (const f of flow.requiredInputs.filter((x) => x.type === "select")) {
      const v = s.values[f.name];
      if (!v || s.offerChecked[f.name] === v) continue;
      s.offerChecked[f.name] = v;
      // We already suggested alternatives for this field once: take their answer.
      if (s.offerChecked[`${f.name}:suggested`] === "1") { s.offerChecked[`${f.name}:suggested`] = ""; continue; }
      const verdict = await checkOffer(v, f, knowledge, llm).catch(() => ({ status: "ok" }) as OfferVerdict);
      if (verdict.status === "ok") {
        // Offered: name the exact item (the customer confirms it in the summary).
        const passages = (await knowledge(v)).slice(0, 6);
        const exact = passages.length ? await exactOfferName(v, passages, llm).catch(() => null) : null;
        if (exact) { s.values[f.name] = exact; s.offerChecked[f.name] = exact; }
        continue;
      }
      if (verdict.status === "not_seen") {
        offerNote = `Say briefly that you can't see ${verdict.missing.length ? verdict.missing.join(", ") : v} in the offer, so the team will confirm whether they can provide it.`;
        continue;
      }
      // Their words stay recorded: we ask once, and if they go on without
      // choosing, the order goes out with what they wrote (they confirm it in
      // the summary) instead of asking the same question again and again.
      s.offerChecked[`${f.name}:suggested`] = "1";
      offerAsk = verdict.status === "several"
        ? `What they asked for (${v}) could be several different offers: ${verdict.options.join("; ")}. Ask which one they mean (they may also leave it to the team).`
        : `Say that you can't see ${verdict.missing.length ? verdict.missing.join(", ") : v} in the offer, and suggest what is available, e.g.: ${verdict.options.join("; ")}. Ask whether one of these suits them, or what else they need.`;
      break;
    }
  }
  const missing = missingRequired(flow, s);

  // What the reply must do - decided here, not by the model.
  let task: string;
  let outcome: "cancel" | "send" | "summary" | "ask";
  // A pause keeps everything; the next time the summary is shown again before anything can be sent.
  if (intent === "pause") { s.stage = "collecting"; outcome = "ask"; task = "The customer wants to pause. Confirm in one or two short sentences that nothing was sent, what you have noted so far stays here, and they can continue whenever they are ready."; }
  else if (intent === "cancel") { outcome = "cancel"; task = "Confirm in one short sentence that you have stopped and nothing was sent to the team (no order or request was placed - do not say an order was cancelled)."; }
  else if (intent === "confirm" && s.stage === "confirming" && !missing.length) { outcome = "send"; task = `Thank them in one short sentence and say their order / request is being passed to the team, who will get back to them.`; }
  else if (offerAsk) { outcome = "ask"; task = offerAsk; }
  else if (!missing.length) { outcome = "summary"; task = "In ONE sentence, ask them to check the summary and confirm it or correct anything. Do not list the details yourself."; }
  else { outcome = "ask"; task = `Ask, briefly, for exactly these details and nothing else: ${missing.slice(0, 2).map((f) => `${f.label}${f.description ? ` (${f.description})` : ""}`).join("; ")}.`; }
  // The summary gives the order's price as computed (structure -> text by the model; the amounts are checked below).
  const priced = outcome === "summary" && pricing ? await pricing : null;
  if (priced) task = `First, in one or two sentences, give the price computed for this order from our price list, with its amounts exactly as below and what each assumes (e.g. the return time; both readings when two are given). Then: ${task}\nComputed for this order:\n${priced.text.slice(0, 2500)}`;
  if (offerNote && outcome !== "cancel" && outcome !== "send") task = `${offerNote} Then: ${task}`;
  const asked = typeof read.question === "string" ? read.question.trim() : "";
  if (asked) s.values.notes = s.values.notes ? `${s.values.notes}; ${asked}` : asked; // the team still sees it
  // The chat answers a question asked along the way itself (chat.ts, before this reply); otherwise the team does, with the order.
  // An answer written just above (chat.ts) - whether or not the form's own reading saw a question: this message continues
  // it. It opened "Dziękujemy za wiadomość! Mamy zapisane zapytanie..." under the answer when the reading saw only details
  // (bostabeton_pl, 2026-12-02).
  if (questionAnswered && outcome !== "cancel") task += " An answer to what they asked has just been written above this message, and this message follows it as its continuation: no greeting or thanks, do not answer or mention the question again - just continue with the details.";
  else if (asked && outcome !== "cancel") task += " They also asked something: do not answer it and promise nothing (no prices, availability or dates); say the team will reply to it together with the order.";

  // The reply as JSON: the message text, and (for the summary) the field names
  // translated into the customer's language.
  const shown = fields.filter((f) => (s.values[f.name] || "").trim());
  const replySystem = `You are the chat assistant of ${brand || "this business"}. Write the assistant's next chat message: short, friendly, no lists. Write it in ${language}; the field names in the task may be in another language - translate them into ${language}. Nothing is sent to the team until the customer confirms the summary - never say that anything was sent, passed on or booked${outcome === "send" ? " (except now: it is being passed on)" : ""}. If a field does not fit what the customer wants (e.g. a delivery address for a renovation job), ask for its sensible equivalent (e.g. the address of the job). Output only JSON.`;
  // The details so far, so the reply addresses the customer as they wrote (their name - "Pan/Pani gotowy/a" was written to "Jan").
  // The answer this message goes under, as written (chat.ts): the model continues a text it can see - told only "an answer
  // is above", it still opened with thanks ("Dziękuję za szczegóły!" in the middle of a reply, bostabeton_pl 2026-12-02).
  const above = typeof questionAnswered === "string" && questionAnswered.trim() ? `Already written to the customer in this same reply (your message is added directly under it):\n"""${questionAnswered.trim().slice(-700)}"""\n` : "";
  const replyUser = `Customer's latest message: """${message.slice(0, 600)}"""
${above}Details the customer has given so far (to address them correctly - don't list them): ${JSON.stringify(s.values).slice(0, 800)}

Your task: ${task}

Output {"message": "the message text"${outcome === "summary" ? `, "labels": {${shown.map((f) => `"${f.name}": "<'${f.label}' translated into ${language}>"`).join(", ")}}` : ""}}.${outcome === "summary" ? ` "labels" holds each field name translated into ${language} (the summary is shown to the customer).` : ""}`;
  // A summary with the order's price and the field names is longer: at 300 tokens its JSON was cut (offline replay 2026-11-05).
  const replyMax = priced ? 800 : 300;
  let out = parseJsonObject(await llm(replySystem, replyUser, replyMax));
  const stray = strayScripts(message, String(out?.message || ""));
  if (stray.length) {
    const again = parseJsonObject(await llm(`${replySystem} Use only the normal alphabet of ${language}; never mix in ${stray.join(" or ")} letters.`, replyUser, replyMax));
    if (again?.message && strayScripts(message, String(again.message)).length === 0) out = again;
  }
  // The model sometimes slips into the language of the field names or of a place
  // name in the message. Jev checks the reply is in the customer's language.
  if (s.language && out?.message) {
    const inLang = async (t: string) => (await jevAsk({ text: t }, { ok: { type: "noul", instructions: `Is \`text\` written in ${s.language}?` } }, 3000))?.ok as { noul?: number } | undefined;
    const v = await inLang(String(out.message));
    if (v && (v.noul ?? 1) < 0.5) {
      const again = parseJsonObject(await llm(`${replySystem} Your previous draft was not in ${s.language}. Write the message ONLY in ${s.language}.`, replyUser, replyMax));
      if (again?.message) out = again;
    }
  }
  // Checked before it goes out (the form's replies were unchecked): before the customer confirms the
  // summary nothing is sent, and the form produces no prices or results - a reply claiming either is
  // written again ("przekazaliśmy Twoje zapytanie", "wycena pojawi się za kilka minut" were sent).
  if (outcome !== "send" && out?.message) {
    // With the order's computed price the summary states it: only a price or result promised for later is a claim then.
    const c = await jevAsk({ reply: String(out.message) }, { claims: { type: "noul", instructions: priced
      ? "Does `reply` say that the order or request was already sent, passed on, booked or confirmed, or promise a quote or result for later (e.g. 'in a few minutes')? Stating a price now is not a promise."
      : "Does `reply` say that the order or request was already sent, passed on, booked or confirmed, or promise a price, quote or result (e.g. 'in a few minutes')?" } }, 3000).catch(() => null);
    if (((c?.claims as { noul?: number } | undefined)?.noul ?? 0) >= 0.6) {
      const again = parseJsonObject(await llm(`${replySystem} Your previous draft said something was already sent or promised ${priced ? "a quote or result for later" : "a price or result"} - nothing is sent before the customer confirms, and this form gives no ${priced ? "results" : "prices or results"}. Write it again without that.`, replyUser, replyMax));
      if (again?.message) out = again;
    }
    // The amounts it states are the computed ones, for what they are computed for (one rewrite).
    const wrong = priced && out?.message ? await priced.check(String(out.message)).catch(() => null) : null;
    if (wrong) {
      const again = parseJsonObject(await llm(`${replySystem} Your previous draft ${wrong} - give the computed amounts exactly as in the task, each for what it is computed for.`, replyUser, replyMax));
      if (again?.message) out = again;
    }
  }
  let reply = String(out?.message || "").trim().slice(0, priced ? 900 : 600);
  if (!reply) throw new Error("collect: empty reply");
  if (outcome === "cancel") return { reply, cancelled: true };
  if (outcome === "send") {
    s.transcript.push(`Assistant: ${reply}`);
    return { reply, inquiry: inquiryOf(flow, s, fields) };
  }
  if (outcome === "summary") { s.stage = "confirming"; reply = `${reply}\n\n${summary(flow, s, out?.labels && typeof out.labels === "object" ? out.labels : {})}`; }
  else s.stage = "collecting";
  s.transcript.push(`Assistant: ${reply}`);
  return { reply };
}
