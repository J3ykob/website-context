import { describe, it, expect } from "vitest";
import { buildPackIndex, pocketPacks, renderPacks } from "../src/llm/packs.js";

const chunk = (id: string, url: string, content: string) => ({ id, catalogId: "offer", content, url, title: `Title ${url}`, type: "content" });
const chunks = [
  chunk("a1", "https://x.pl/a", "Cennik: makijaż 300 zł. " + "a".repeat(200)),
  chunk("a2", "https://x.pl/a", "Dojazd 2 zł za km. " + "b".repeat(200)),
  chunk("b1", "https://x.pl/b", "Stopka: zadzwoń do nas. " + "c".repeat(200)),
  chunk("c1", "https://x.pl/c", "Stopka: zadzwoń do nas. " + "c".repeat(200)),
  chunk("d1", "https://x.pl/d", "Regulamin. " + "d".repeat(5000)),
];
const index = buildPackIndex({ catalogs: [{ id: "offer", name: "Offer" }], chunks } as any)!;

describe("pocket selector: passages chosen one by one", () => {
  it("best passage first, a page's passages together, a repeated opening once", () => {
    const packs = pocketPacks(index, chunks, [0.2, 0.9, 0.6, 0.5, 0.1], 40000);
    expect(packs.map((p) => p.id)).toEqual(["page:https://x.pl/a", "page:https://x.pl/b", "page:https://x.pl/d"]);
    expect(packs[0].chunks.map((c) => c.id)).toEqual(["a2", "a1"]);
  });
  it("a passage that does not fit is skipped, a smaller one after it is taken", () => {
    const packs = pocketPacks(index, chunks, [0.2, 0.3, 0.1, 0, 0.9], 600);
    expect(packs.flatMap((p) => p.chunks.map((c) => c.id))).toEqual(["a2", "a1"]);
  });
  it("what the owner typed (no page) is a pack of its own, and all of it reaches the prompt", () => {
    const typed = { id: "manual_1", catalogId: "", content: "wyceny indywidualnie, cena wstępna 500 zł", url: "", title: "wyceny", type: "manual" };
    const packs = pocketPacks(index, [...chunks, typed], [0.2, 0.9, 0.6, 0.5, 0.1, 0.95], 40000);
    expect(packs[0].id).toBe("hit:manual_1");
    const r = renderPacks(packs, 40000);
    expect(r.passages).toHaveLength(5);
    expect(r.text).toContain("500 zł");
  });
});

describe("pocket selector: cut-off and floor", () => {
  it("passages scored below the cut-off are left out - none above it, nothing chosen", () => {
    expect(pocketPacks(index, chunks, [0.2, 0.9, 0.6, 0.5, 0.1], 40000, 0.55).flatMap((p) => p.chunks.map((c) => c.id))).toEqual(["a2", "b1"]);
    expect(pocketPacks(index, chunks, [0.2, 0.1, 0.1, 0.1, 0.1], 40000, 0.25)).toEqual([]);
  });
  it("a passage the floor already carries is not taken again", () => {
    const floor = [index.packs.get("page:https://x.pl/a")!];
    expect(pocketPacks(index, chunks, [0.9, 0.9, 0.6, 0, 0], 40000, 0.5, floor).flatMap((p) => p.chunks.map((c) => c.id))).toEqual(["b1"]);
  });
});
