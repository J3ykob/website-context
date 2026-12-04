/**
 * Adds to stored quoting models which of their items are the same product or service under several ids
 * (src/pricing/model.ts twinItems) - for models built before a build did it itself. Nothing is built again.
 *
 *   npx tsx scripts/pricing-twins.ts <tenant> [<tenant> ...] [--dry]     (needs R2 + OPENROUTER_API_KEY env)
 *   env: TWINS_MODEL (default anthropic/claude-sonnet-5.5)
 */
import { loadPricing, savePricing, twinItems, catalogFor, reasonedLlm } from "../src/pricing/model.js";

const dry = process.argv.includes("--dry");
for (const tenant of process.argv.slice(2).filter((a) => !a.startsWith("--"))) {
  const pb = await loadPricing(tenant).catch(() => null);
  if (!pb) { console.log(`${tenant}: no stored model`); continue; }
  const usage = { usd: 0 };
  const twins = await twinItems(pb, reasonedLlm(process.env.TWINS_MODEL || "anthropic/claude-sonnet-5.5", usage)).catch((e) => { console.log(`${tenant}: ${(e as Error).message.slice(0, 200)}`); return undefined; });
  if (!twins) { console.log(`${tenant}: no answer - left as it is`); continue; }
  const before = (await catalogFor({ ...pb, twins: undefined })).items.length, after = (await catalogFor({ ...pb, twins })).items.length;
  console.log(`${tenant}: ${twins.length} group(s), the reader's items ${before} -> ${after}, $${usage.usd.toFixed(3)}${dry ? " (dry run)" : ""}`);
  for (const g of twins) console.log(`   ${g.items.map((id, k) => (k < Math.max(1, g.priced) ? id : `~${id}`)).join(" | ")}`);
  if (!dry) await savePricing({ ...pb, twins });
}
process.exit(0);
