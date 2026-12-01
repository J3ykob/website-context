/**
 * Multi-tenant server — serves multiple website-context tenants from a single process.
 *
 * Required env vars:
 *   OPENROUTER_API_KEY — for LLM inference
 *
 * Optional env vars:
 *   PORT — server port (default: 3211)
 *   BGE_URL — full base URL of the BGE embedding service (e.g. https://bge-embed.<acct>.workers.dev); takes precedence
 *   BGE_HOST — BGE embedding server host (plain http)
 *   BGE_PORT — BGE embedding server port
 */

import { resolve, dirname, sep } from "path";
import { fileURLToPath } from "url";
import { readFile, writeFile, appendFile } from "fs/promises";
import { loadCfToken } from "../src/storage/cf-auth.js";
import { CloudflareVectorizeStore } from "../src/embeddings/vectorize-store.js";
import { extractFile } from "../src/knowledge/extract-file.js";
import { isImageUpload, extractImage, imageTextToBlocks } from "../src/knowledge/extract-image.js";
import { BGEEmbeddingProvider, bgeBaseUrl } from "../src/embeddings/bge-provider.js";
import { fetchPage } from "../src/scraper/fetcher.js";
import { extractPage } from "../src/scraper/extractor.js";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import express from "express";
import cors from "cors";
import { recordEvent, getEmailForTenant, getTemplateStats, getCountryBreakdown, getIndustryBreakdown, getFunnel, getDailyStats, recordEmailEvent, assignVariant, recordExperimentEvent, getExperimentResults, getConversationSummary, getConversation } from "../src/analytics/d1.js";
import {
  logMessage,
  getConversations,
  getConversationStats,
  getMessages,
  getFirstMessages,
  getIntentBreakdown,
  getTopQuestions,
  logUnknownQuestion,
  getUnknownQuestions,
  clearUnknownQuestions,
  clearUnknownQuestions,
} from "../src/storage/conversation-store.js";
import { randomBytes, createHmac, timingSafeEqual } from "crypto";
import {
  runMigrations,
  createTenant,
  createManualTenant,
  ensureTenant,
  getTenant,
  getTenantByDomain,
  updateTenant,
  listTenants,
  hydrateRegistry,
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  generateApiKey,
  ScrapeWorker,
  TenantManager,
  sendWelcomeEmail,
  ownerByEmail,
  requestPasswordReset,
  resetPassword,
  resetTtlMinutes,
  resetsOn,
  checkResetToken,
  setupLinkMark,
  confirmAddress,
} from "../src/multi-tenant/index.js";
import {
  saveFlow,
  getFlows,
  getFlow,
  deleteFlow,
  updateFlow,
} from "../src/flows/flow-store.js";
import { analyzeRecordedFlow } from "../src/flows/analyzer.js";
import { OpenRouterProvider } from "../src/llm/openrouter-provider.js";
import { analyzeIntents, invalidateIntents } from "../src/analytics/intent-engine.js";
import { nextInterviewQuestion, synthesizeKB, type InterviewTurn } from "../src/onboarding/interview.js";
import { renderSitePage } from "../src/site/render-site.js";
import { generateSiteSpec, generateSiteHtml } from "../src/site/generate.js";
import {
  detectPlatform,
  extractMessage,
  sendReply,
  verifyWebhook,
  getVerifyToken,
  validateConfig,
  ChannelSessionStore,
} from "../src/channels/index.js";
import type { MetaChannelConfig } from "../src/channels/index.js";
import { attachVoiceRelayWS } from "../src/voice/conversation-relay.js";
import { mintRelayToken } from "../src/voice/relay-token.js";
import { jevAsk, jevHealth } from "../src/llm/jev.js";
import { clientIp } from "../src/security/client-ip.js";
import { recordVisit, siteStats, type VisitKind } from "../src/analytics/site-visits.js";
import { ecosystemOf } from "../src/ecosystem/ask.js";
import { verifiedHistory, signAssistant } from "../src/security/history-sig.js";
import { budgetBefore, budgetAfter, setBudgetAlert } from "../src/security/budget.js";
import { logAbuse, bump } from "../src/security/quota.js";
import { elevenChatCompletions, elevenRegisterTwiml } from "../src/voice/eleven-llm.js";
import { registerAgentRoutes } from "../src/agent/routes.js";
import { registerOfferRoutes } from "../src/offer/routes.js";
import { registerProjectRoutes } from "../src/projects/routes.js";
import { setStoppedNumbers } from "../src/projects/notify-channels.js";
import { LEGAL_PAGES, legalVars, fillLegal } from "../src/legal/pages.js";
import { getHandoff, markHandoffOpened } from "../src/ecosystem/handoff.js";
import { turnUsage, newTurnUsage } from "../src/llm/turn-usage.js";
import { guessLang, BACKEND_DOWN } from "../src/llm/lang.js";
// The visitor's latest message of a /api/chat request (for the language of fixed replies).
const lastUserText = (req: any): string => {
  const m = Array.isArray(req.body?.messages) ? req.body.messages : [];
  return String([...m].reverse().find((x: any) => x?.role === "user")?.content || req.body?.message || "");
};
import { routeOf } from "../src/llm/chat.js";
import { ensureCollectFlow } from "../src/flows/collect-store.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const port = parseInt(process.env.PORT || "3211");
// Admin secret: env-only. The old committed default ("whisp-admin-2026") is public
// (it's in git history + client scripts), so it is explicitly rejected. When the secret
// is missing/weak/default we FAIL CLOSED (every admin route 403s) rather than crash the
// process — a boot crash would silently keep the previous deploy live (deploy-awareness).
const ADMIN_SECRET = process.env.ADMIN_SECRET || "";
const ADMIN_SECRET_OK = ADMIN_SECRET.length >= 24 && ADMIN_SECRET !== "whisp-admin-2026";
if (!ADMIN_SECRET_OK) {
  console.error("[SECURITY] ADMIN_SECRET is unset/weak/default — ALL /api/admin/* routes are DISABLED (fail-closed). Set a strong (>=24 char) ADMIN_SECRET env var.");
}

if (!process.env.OPENROUTER_API_KEY) {
  console.error("OPENROUTER_API_KEY environment variable is required");
  process.exit(1);
}

const LOG_RING: { ts: string; level: string; msg: string }[] = [];
const LOG_MAX = 500;

const DATA_DIR = resolve(__dirname, "../data");
// Files that live only on this disk come back from R2 on a new server before they are read (src/storage/disk-mirror.ts).
const { mirror, restoreDisk } = await import("../src/storage/disk-mirror.js");
await restoreDisk(DATA_DIR);
const DEMO_VISITS_PATH = resolve(DATA_DIR, "demo-visits.json");
const DEMO_VISITS_MAX = 2000;
let DEMO_VISITS: { ts: string; tenantId: string; domain: string; ip: string; ref: string; ua: string }[] = [];
try { DEMO_VISITS = JSON.parse(require("fs").readFileSync(DEMO_VISITS_PATH, "utf-8")); } catch {}

let demoVisitsDirty = false;
setInterval(async () => {
  if (!demoVisitsDirty) return;
  demoVisitsDirty = false;
  await writeFile(DEMO_VISITS_PATH, JSON.stringify(DEMO_VISITS, null, 2)).then(() => mirror(DEMO_VISITS_PATH)).catch(() => {});
}, 5000);
function pushLog(level: string, msg: string) {
  LOG_RING.push({ ts: new Date().toISOString(), level, msg });
  if (LOG_RING.length > LOG_MAX) LOG_RING.shift();
}
const origLog = console.log;
const origErr = console.error;
const origWarn = console.warn;
console.log = (...args: unknown[]) => { pushLog("info", args.map(String).join(" ")); origLog(...args); };
console.error = (...args: unknown[]) => { pushLog("error", args.map(String).join(" ")); origErr(...args); };
console.warn = (...args: unknown[]) => { pushLog("warn", args.map(String).join(" ")); origWarn(...args); };

// Initialize database
runMigrations();
console.log("[multi-tenant] Database initialized");

// Load the Cloudflare API token (D1/Vectorize/R2 auth) and hydrate the tenant
// registry cache from D1 (source of truth) BEFORE any service uses the registry —
// the worker's recoverStuckJobs() reads listTenants(). Registry reads are then
// synchronous off this cache (refreshed every 60s).
await loadCfToken();
const hydratedCount = await hydrateRegistry();
console.log(`[multi-tenant] Registry hydrated from D1: ${hydratedCount} tenants`);

// Initialize services
const worker = new ScrapeWorker();
worker.recoverStuckJobs();
const tenantManager = new TenantManager();
const channelSessions = new ChannelSessionStore();

// Express app
const app = express();
app.use(cors());
// The raw body is kept for webhook signatures (Meta, Resend).
app.use(express.json({ limit: "5mb", verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
// Twilio webhooks POST application/x-www-form-urlencoded bodies — needed for /api/voice/* routes.
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
// Baseline security headers (safe for the cross-origin widget — no framing/CSP changes here).
// strict-origin-when-cross-origin stops the admin ?secret= query string leaking via Referer.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// --- Rate limiting ---
const signupRateMap = new Map<string, { count: number; resetAt: number }>();
const chatRateMap = new Map<string, { mc: number; ms: number; hc: number; hs: number }>();

function checkSignupRate(ip: string): boolean {
  const now = Date.now();
  let entry = signupRateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 3600000 };
    signupRateMap.set(ip, entry);
  }
  // 20/h per IP (was 5 - one office or a trade fair trying a few sites locked out for an hour; docs/limits.md).
  if (entry.count >= (Number(process.env.SIGNUP_PER_HOUR) || 20)) return false;
  entry.count++;
  return true;
}

function checkChatRate(sessionId: string): { ok: boolean; retry?: number } {
  const now = Date.now();
  let e = chatRateMap.get(sessionId);
  if (!e) { e = { mc: 0, ms: now, hc: 0, hs: now }; chatRateMap.set(sessionId, e); }
  if (now - e.ms > 60000) { e.mc = 0; e.ms = now; }
  if (now - e.hs > 3600000) { e.hc = 0; e.hs = now; }
  if (e.mc >= 20) return { ok: false, retry: Math.ceil((e.ms + 60000 - now) / 1000) };
  if (e.hc >= 100) return { ok: false, retry: Math.ceil((e.hs + 3600000 - now) / 1000) };
  e.mc++; e.hc++;
  return { ok: true };
}

// Per-IP backstop. The session limiter above is keyed on a client-supplied,
// per-pageload-random sessionId, so a scripted client can mint unlimited sessions
// and drain shared OpenRouter credits (402-ing every prospect's demo). This caps by
// IP too. Limits are deliberately generous (3x the session limit) so a real
// conversation — even several people behind one office/carrier NAT — never trips it;
// only sustained scripted abuse does.
const ipChatRateMap = new Map<string, { mc: number; ms: number; hc: number; hs: number }>();
function checkIpChatRate(ip: string): { ok: boolean; retry?: number } {
  const now = Date.now();
  let e = ipChatRateMap.get(ip);
  if (!e) { e = { mc: 0, ms: now, hc: 0, hs: now }; ipChatRateMap.set(ip, e); }
  if (now - e.ms > 60000) { e.mc = 0; e.ms = now; }
  if (now - e.hs > 3600000) { e.hc = 0; e.hs = now; }
  if (e.mc >= 60) return { ok: false, retry: Math.ceil((e.ms + 60000 - now) / 1000) };
  if (e.hc >= 600) return { ok: false, retry: Math.ceil((e.hs + 3600000 - now) / 1000) };
  e.mc++; e.hc++;
  return { ok: true };
}

// Cleanup stale rate limit entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of signupRateMap) if (now > e.resetAt) signupRateMap.delete(k);
  for (const [k, e] of chatRateMap) if (now - e.hs > 3600000) chatRateMap.delete(k);
  for (const [k, e] of ipChatRateMap) if (now - e.hs > 3600000) ipChatRateMap.delete(k);
}, 600000);

// --- Auth middleware ---
async function authMiddleware(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const token = authHeader.slice(7);
  let tenantId: string | null = null;
  try { tenantId = await validateSession(token); } catch { tenantId = null; }
  if (!tenantId) {
    res.status(401).json({ error: "Invalid or expired session" });
    return;
  }

  (req as any).tenantId = tenantId;
  // The panel is paid (src/billing/plan.ts); the widget is free, so its install code and the plan itself
  // stay open. An admin's support session is let in.
  if (!token.startsWith("adm-") && !PANEL_FREE.some((p) => req.path === p || req.path.startsWith(`${p}/`))) {
    if (!(await panelOpen(req, tenantId))) { res.status(402).json({ error: "Subscription required", plan: true }); return; }
  }
  next();
}
// The panel is open: the site's own subscription or exemption, or a plan given to the address of the account this
// session logged in to (src/multi-tenant/sites.ts addressPlan).
async function panelOpen(req: express.Request, tenantId: string): Promise<boolean> {
  const { hasPanel } = await import("../src/billing/plan.js");
  if (await hasPanel(tenantId).catch(() => false)) return true;
  const { account } = await siteOwner(req);
  if (!account) return false;
  const { addressPlan } = await import("../src/multi-tenant/sites.js");
  return addressPlan(account, tenantId);
}
const PANEL_FREE = ["/api/dashboard/embed-code", "/api/dashboard/billing", "/api/dashboard/sites", "/api/dashboard/switch-site"];
// Where Stripe sends the business back: our own address (BASE_URL), never the request's Host header.
function publicBase(): string {
  let base = (process.env.BASE_URL || "").trim();
  if (!base.startsWith("http")) base = "https://whisp.so";
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
}

// --- Security helpers ---
// Constant-time string compare (avoids leaking secret length/prefix via timing).
function safeStrEq(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// Admin authorization. Prefers the X-Admin-Secret header (or Authorization: Bearer);
// the ?secret= query param is accepted as a deprecated fallback for existing clients
// (it leaks into access logs — migrate callers to the header, then drop query support).
// Fails closed when ADMIN_SECRET is unset/weak/default.
function adminOk(req: express.Request): boolean {
  if (!ADMIN_SECRET_OK) return false;
  const provided =
    (req.get("x-admin-secret") || "").trim() ||
    (req.get("authorization") || "").replace(/^Bearer\s+/i, "").trim() ||
    ((req.query.secret as string) || "").trim();
  return !!provided && safeStrEq(provided, ADMIN_SECRET);
}

// Map a user-supplied tenant id to a safe directory strictly inside DATA_DIR.
// Returns null on any traversal/charset violation. Used by file read/write routes.
function safeTenantDir(rawId: unknown): { id: string; dir: string } | null {
  const id = String(rawId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!id) return null;
  const dir = resolve(DATA_DIR, id);
  if (dir !== DATA_DIR && !dir.startsWith(DATA_DIR + sep)) return null;
  return { id, dir };
}

// Per-account auth attempt throttle (brute-force protection). Keyed on the target
// account (email / tenantId), NOT the proxy IP — so it can't be defeated by IP rotation
// and can't be abused to lock every user out at once via a shared proxy address.
const authAttemptMap = new Map<string, { count: number; resetAt: number }>();
function checkAuthAttempt(key: string): boolean {
  const now = Date.now();
  let e = authAttemptMap.get(key);
  if (!e || now > e.resetAt) { e = { count: 0, resetAt: now + 15 * 60 * 1000 }; authAttemptMap.set(key, e); }
  if (e.count >= 10) return false;
  e.count++;
  return true;
}
setInterval(() => { const now = Date.now(); for (const [k, e] of authAttemptMap) if (now > e.resetAt) authAttemptMap.delete(k); }, 600000);

// --- Public routes ---

// Traffic log for /admin/stats (src/analytics/site-visits.ts): fire-and-forget, never delays or breaks the page.
// "Internal" = us: an admin request, the demo-pass browser, a probe, an exempt IP.
function trackVisit(req: express.Request, kind: VisitKind, path: string, tenantId?: string): void {
  const ip = clientIp(req);
  const internal = adminOk(req) || demoPassOk(req) || statsPassOk(req) || !!req.headers["x-whisp-probe"] || (req.query as any)?.probe === "1"
    || (process.env.QUOTA_EXEMPT_IPS || "79.184.118.71").split(",").map((x) => x.trim()).includes(ip) || ip.startsWith("127.");
  void recordVisit({
    kind, path, tenantId, query: req.query as Record<string, unknown>, referer: String(req.headers["referer"] || ""),
    host: req.get("host") || "whisp.so", ip, ua: String(req.headers["user-agent"] || ""), internal, salt: ADMIN_SECRET,
  });
}

// Landing page
app.get("/", (req, res) => {
  const landingPath = resolve(__dirname, "../public/landing/index.html");
  if (existsSync(landingPath)) {
    trackVisit(req, "page", "/");
    res.sendFile(landingPath);
  } else {
    res.json({ status: "ok", service: "website-context multi-tenant" });
  }
});

// Claim page — "Your website already has a chatbot"
app.get("/claim", (req, res) => {
  trackVisit(req, "page", "/claim");
  res.sendFile(resolve(__dirname, "../public/claim/index.html"));
});

// Pricing page
app.get("/pricing", (_, res) => {
  // One offer, in one place: the landing page's pricing section (EN/PL).
  res.redirect(301, "/#pricing");
});

// Widget JS
app.get("/widget.js", (_, res) => {
  res.sendFile(resolve(__dirname, "../public/widget.js"));
});

// Public widget config (for embed snippet to fetch startExpanded etc.)
app.get("/api/widget-config/:tenantId", (req, res) => {
  const tenant = getTenant(req.params.tenantId);
  if (!tenant) { res.status(404).json({}); return; }
  const s = tenant.settings || {};
  res.json({
    startExpanded: s.startExpanded || false,
    forceTheme: s.forceTheme || "auto",
    brandName: s.brandName || tenant.brandName || "",
  });
});

// Tenant screenshot (for demo background) - local disk, then R2
app.get("/api/screenshot/:tenantId", async (req, res) => {
  // Charset-sanitize first: strips '.' and '/', which closes both the local sendFile
  // traversal and the R2-key traversal (cross-tenant object read) on this public route.
  const tid = (req.params.tenantId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!tid) { res.status(404).json({ error: "No screenshot available" }); return; }
  // Prefer the compressed .jpg (~250KB), fall back to legacy .png (~3.7MB). The browser
  // cache header means repeat demo views don't re-download the image at all.
  const VARIANTS = [["screenshot.jpg", "image/jpeg"], ["screenshot.png", "image/png"]] as const;
  const cache = "public, max-age=86400, immutable";
  // Try local disk first
  for (const id of [tid, tid.replace(/-/g, "_"), tid.replace(/_/g, "-")]) {
    for (const [file, type] of VARIANTS) {
      const p = resolve(__dirname, `../data/${id}/${file}`);
      if (existsSync(p)) { res.set("Cache-Control", cache); res.type(type); res.sendFile(p); return; }
    }
  }
  // Stream from R2 — do NOT cache to local disk. Screenshots fill the small persistent
  // disk, which makes the SQLite registry fail to write (SQLITE_FULL) and silently
  // breaks new tenant registration -> dead demos. R2 is the source of truth.
  try {
    const { downloadTenantFileStrict } = await import("../src/storage/r2.js");
    for (const [file, type] of VARIANTS) {
      const data = await downloadTenantFileStrict(tid, file)
        || await downloadTenantFileStrict(tid.replace(/-/g, "_"), file);
      if (data) { res.set("Cache-Control", cache); res.type(type).send(data); return; }
    }
    // Cleanly absent (not an R2 error) — genuine 404.
    res.status(404).json({ error: "No screenshot available" });
  } catch (e: any) {
    // R2 auth/network/throttle error — distinct from a missing image so monitoring
    // can tell an outage apart from "this tenant has no screenshot".
    console.error(`[screenshot] R2 error for ${tid}: ${e?.message || e}`);
    res.status(500).json({ error: "screenshot_backend_unavailable" });
  }
});

// Personalized landing page — showcases the AI assistant for a prospect
app.get("/for/:tenantId", async (req, res) => {
  const tenant = getTenant(req.params.tenantId);
  if (!tenant || tenant.status !== "active") {
    res.status(404).send("Not ready yet.");
    return;
  }

  const host = req.get("host") || "whisp.so";
  const baseUrl = process.env.BASE_URL || "https://" + host;
  const brand = tenant.brandName || tenant.domain;
  const demoUrl = `${baseUrl}/demo/${tenant.id}`;
  const screenshotUrl = `${baseUrl}/api/screenshot/${tenant.id}`;

  // Generate sample Q&As on the fly
  const questions = [
    "What do you do?",
    "How can I contact you?",
    "Where are you located?",
  ];

  const qas: { q: string; a: string }[] = [];
  const chat = await tenantManager.getChatForTenant(tenant.id);
  for (const q of questions) {
    try {
      const resp = await chat.chat([{ role: "user", content: q }], `landing_${tenant.id}_${Date.now()}`);
      // Skip ungrounded answers — never freeze a hallucination/fallback about the
      // prospect's own business into their static showcase page.
      if (resp.grounded === false || !resp.message || !resp.message.trim()) continue;
      qas.push({ q, a: resp.message.slice(0, 300) + (resp.message.length > 300 ? "..." : "") });
    } catch {
      // skip failed questions
    }
  }

  // If nothing came back grounded, the demo isn't really ready — don't render a
  // hollow showcase. (The background sweep will also have demoted it to 'broken'.)
  if (qas.length === 0) {
    res.status(404).send("Not ready yet.");
    return;
  }

  // Escape LLM output before the bold/newline transforms so an answer containing
  // HTML/script can't inject into the page.
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const qaHtml = qas.map(({ q, a }) => `
    <div class="qa">
      <div class="qa-q">${esc(q)}</div>
      <div class="qa-a">${esc(a).replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>")}</div>
    </div>
  `).join("");

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI Assistant for ${brand}</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link href="/fonts/fonts.css" rel="stylesheet">
<style>
* { margin:0; padding:0; box-sizing:border-box; }
body { font-family:"Archivo",sans-serif; background:#0a0e1a; color:#f1f5f9; min-height:100vh; }
.container { max-width:720px; margin:0 auto; padding:40px 24px 80px; }
.badge { display:inline-block; font-size:11px; font-weight:600; color:#3b82f6; background:rgba(59,130,246,0.1); border:1px solid rgba(59,130,246,0.2); padding:4px 12px; border-radius:10px; margin-bottom:24px; }
h1 { font-family:"DM Serif Display",serif; font-size:clamp(28px,4vw,40px); line-height:1.2; margin-bottom:12px; }
h1 em { color:#3b82f6; font-style:italic; }
.sub { color:#94a3b8; font-size:16px; line-height:1.6; margin-bottom:40px; }
.screenshot-wrap { border-radius:16px; overflow:hidden; border:1px solid rgba(255,255,255,0.08); margin-bottom:48px; position:relative; }
.screenshot-wrap img { width:100%; display:block; }
.screenshot-overlay { position:absolute; inset:0; background:linear-gradient(transparent 60%, #0a0e1a 100%); }
.section-label { font-size:12px; font-weight:700; text-transform:uppercase; letter-spacing:0.1em; color:#64748b; margin-bottom:20px; }
.qa { margin-bottom:24px; }
.qa-q { font-size:14px; font-weight:600; color:#3b82f6; margin-bottom:8px; padding-left:16px; border-left:2px solid #3b82f6; }
.qa-a { font-size:14px; color:#cbd5e1; line-height:1.7; padding-left:16px; }
.cta-section { text-align:center; margin-top:48px; padding-top:40px; border-top:1px solid rgba(255,255,255,0.06); }
.cta-section h2 { font-family:"DM Serif Display",serif; font-size:24px; margin-bottom:12px; }
.cta-section p { color:#94a3b8; font-size:15px; margin-bottom:28px; }
.cta-btn { display:inline-block; background:#3b82f6; color:#fff; font-size:15px; font-weight:700; padding:14px 32px; border-radius:12px; text-decoration:none; transition:all 0.2s; }
.cta-btn:hover { background:#2563eb; transform:translateY(-1px); box-shadow:0 4px 16px rgba(59,130,246,0.3); }
.note { color:#64748b; font-size:13px; margin-top:16px; }
.footer { text-align:center; margin-top:48px; color:#334155; font-size:12px; }
.footer a { color:#475569; }
</style>
</head>
<body>
<div class="container">
  <div class="badge">Whisp AI</div>
  <h1>I built an AI assistant<br>for <em>${brand}</em></h1>
  <p class="sub">It read your entire website and can answer visitor questions 24/7 - services, pricing, contact info, anything on your site.</p>

  <div class="screenshot-wrap">
    <img src="${screenshotUrl}" alt="${brand}" decoding="async" fetchpriority="high">
    <div class="screenshot-overlay"></div>
  </div>

  <div class="section-label">Here's what it knows</div>
  ${qaHtml}

  <div class="cta-section">
    <h2>Try it yourself</h2>
    <p>Ask it anything about ${brand} - it already knows your website.</p>
    <a class="cta-btn" href="${demoUrl}">Open the AI assistant</a>
    <p class="note">Free - no signup, no credit card. One line of code to add to your site.</p>
  </div>

  <div class="footer">
    <p>Jakub - <a href="https://whisp.so">whisp.so</a></p>
  </div>
</div>
</body>
</html>`);
});

// Hand-off link from another business's bot: open this business's bot with the
// conversation so far. The token travels in the URL fragment (#...), so it never
// reaches the destination site's server logs. Destination: the tenant's demo
// page (its site + our widget) until the widget runs on its own site.
app.get("/h/:token", async (req, res) => {
  const h = await getHandoff(String(req.params.token)).catch(() => null);
  if (!h || !getTenant(h.toTenant)) {
    res.status(410).send("<!DOCTYPE html><html lang=\"pl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"></head><body style=\"font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;color:#64748b;text-align:center;padding:16px\"><p>Ten link wygasł. / This link has expired.</p></body></html>");
    return;
  }
  res.set("Cache-Control", "no-store");
  res.redirect(302, `/demo/${encodeURIComponent(h.toTenant)}#wctx_handoff=${h.token}`);
});

// The widget of the destination business reads the hand-off (and marks it opened).
app.get("/api/handoff/:token", async (req, res) => {
  const h = await getHandoff(String(req.params.token)).catch(() => null);
  if (!h) { res.status(404).json({ error: "expired" }); return; }
  markHandoffOpened(h.token).catch(() => {});
  res.set("Cache-Control", "no-store");
  res.json({ toTenant: h.toTenant, fromLabel: h.fromLabel, transcript: h.transcript, need: h.need });
});

// Demo page — standalone chat for a tenant (no embed needed)
// Self-heal: a tenant can be missing from Render's registry even though it was
// scraped (vectors in Vectorize, files in R2) — e.g. the VPS outreach scraped +
// emailed it but the Render registration call failed (a restart/blip). R2 is the
// source of truth for scraped data, so if context-meta.json exists there we
// recreate the registry row on demand and the demo/chat just works.
async function reconcileTenantFromR2(requestedId: string): Promise<any | null> {
  try {
    const { downloadTenantFile } = await import("../src/storage/r2.js");
    let buf = await downloadTenantFile(requestedId, "context-meta.json");
    if (!buf) buf = await downloadTenantFile(requestedId.replace(/-/g, "_"), "context-meta.json");
    if (!buf) return null;
    const meta = JSON.parse(buf.toString());
    const id: string = meta.tenantId || requestedId;
    const siteUrl: string = meta.siteUrl || `https://${id.replace(/_/g, ".")}`;
    let domain: string;
    try { domain = new URL(siteUrl).hostname; } catch { domain = id.replace(/_/g, "."); }
    const t = ensureTenant(id, `info@${domain}`, domain, siteUrl);
    if (t) {
      // Don't trust meta.chunksCount (it can be stale/optimistic) — a tenant must
      // not self-heal to 'active' unless its vectors are actually queryable now.
      let queryable = false;
      try { queryable = await new CloudflareVectorizeStore({ tenantId: id }).hasVectors(); } catch { /* treat as not queryable */ }
      updateTenant(t.id, { status: queryable ? "active" : "broken", chunksCount: meta.chunksCount || 0, pagesCount: meta.pagesCount || 0, lastScrapedAt: meta.lastScrapedAt || null });
      console.log(`[self-heal] reconciled tenant ${t.id} from R2 -> ${queryable ? "active" : "broken (0 queryable vectors)"}`);
      return getTenant(t.id);
    }
    return t;
  } catch (e: any) {
    console.error(`[self-heal] ${requestedId} failed: ${e?.message || e}`);
    return null;
  }
}

// Self-serve onboarding page shown when a demo isn't live yet: lets the visitor claim the
// site (we scrape it on demand) and get emailed when their assistant is ready.
function buildOnboardPage(opts: { siteUrl: string; brand: string; state: "onboard" | "building"; baseUrl: string; tenantId?: string }): string {
  const safeBrand = (opts.brand || "this website").replace(/[<>]/g, "");
  const safeUrl = (opts.siteUrl || "").replace(/"/g, "&quot;");
  const safeTid = (opts.tenantId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  const building = opts.state === "building";
  const body = building
    ? `<div class="ok"><div class="spinner"></div>
        <h1>Building ${safeBrand}'s assistant...</h1>
        <p class="sub">We're reading the website and training the AI live - this page updates itself. Usually about 90 seconds. We'll also email you the link.</p>
        <div class="prog-wrap">
          <div class="prog-bar"><div class="prog-fill" id="prog-fill"></div></div>
          <div class="pstep" id="ps1"><span class="pdot"></span><span>Queued</span></div>
          <div class="pstep" id="ps2"><span class="pdot"></span><span>Reading &amp; indexing the website</span></div>
          <div class="pstep" id="ps3"><span class="pdot"></span><span>Assistant ready</span></div>
        </div>
        <div id="perr"></div></div>`
    : `<div class="badge">Whisp AI</div>
        <h1>${safeBrand} doesn't have an AI assistant yet</h1>
        <p class="sub">We'll read the entire website and build a chat assistant that answers visitor questions 24/7 - a free, working preview in a few minutes.</p>
        <div id="err"></div>
        <label>Website</label>
        <input id="url" type="text" inputmode="url" autocapitalize="none" spellcheck="false" value="${safeUrl}" placeholder="example.com" />
        <label>Your email (we'll notify you when it's ready)</label>
        <input id="email" type="email" placeholder="you@company.com" />
        <button id="go" type="button">Build my AI assistant</button>
        <p class="fine">Free preview. We only read public pages. No card required.</p>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeBrand} - AI assistant</title>
<link href="/fonts/fonts.css" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#0a0e1a;color:#e7e9ee;font-family:'Archivo',-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px}
.card{width:100%;max-width:480px;background:rgba(22,24,34,0.92);border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:40px 36px;box-shadow:0 8px 32px rgba(0,0,0,0.35)}
.badge{display:inline-block;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#60a5fa;margin-bottom:18px}
h1{font-family:'DM Serif Display',Georgia,serif;font-weight:400;font-size:27px;line-height:1.25;margin:0 0 12px}
p.sub{font-size:15px;color:#9aa3b2;line-height:1.6;margin:0 0 26px}
label{display:block;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:#7b8494;margin:0 0 7px}
input{width:100%;padding:13px 15px;border-radius:10px;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.05);color:#f1f5f9;font-family:inherit;font-size:15px;margin-bottom:18px}
input::placeholder{color:#64748b}
input:focus{outline:none;border-color:#3b82f6;box-shadow:0 0 0 2px rgba(59,130,246,0.5)}
button{width:100%;padding:15px;border:none;border-radius:10px;background:#3b82f6;color:#fff;font-family:inherit;font-size:15px;font-weight:600;cursor:pointer;transition:all 0.15s ease}
button:hover{background:#2563eb;transform:translateY(-1px)}button:disabled{opacity:0.6;cursor:default;transform:none}
.fine{font-size:12px;color:#5b6472;margin-top:16px;line-height:1.5}
.ok{text-align:center}
.spinner{width:34px;height:34px;border:3px solid rgba(255,255,255,0.15);border-top-color:#3b82f6;border-radius:50%;animation:spin 0.9s linear infinite;margin:0 auto 22px}
@keyframes spin{to{transform:rotate(360deg)}}
#err{color:#f87171;font-size:13px;margin:0 0 14px;display:none}
.prog-wrap{margin:22px 0 4px;text-align:left}
.prog-bar{height:6px;background:rgba(255,255,255,0.08);border-radius:999px;overflow:hidden;margin-bottom:16px}
.prog-fill{height:100%;width:2%;border-radius:999px;background:linear-gradient(90deg,#3b82f6,#60a5fa);transition:width 0.6s ease}
.pstep{display:flex;align-items:center;gap:10px;font-size:13.5px;color:#5b6472;padding:5px 0}
.pstep .pdot{width:9px;height:9px;border-radius:999px;background:rgba(255,255,255,0.15);flex:none;transition:background 0.3s ease}
.pstep.on{color:#e7e9ee}
.pstep.on .pdot{background:#3b82f6;animation:pulse-dot 1.6s ease infinite}
.pstep.done{color:#9aa3b2}
.pstep.done .pdot{background:#10b981;animation:none}
@keyframes pulse-dot{0%,100%{box-shadow:0 0 0 3px rgba(59,130,246,0.25)}50%{box-shadow:0 0 0 7px rgba(59,130,246,0.05)}}
#perr{color:#f87171;font-size:13px;margin-top:14px;display:none;text-align:center}
</style></head>
<body><div class="card" id="card">${body}</div>
<script>
(function(){
  var go=document.getElementById('go'); if(!go) return;
  go.addEventListener('click', function(){
    var url=document.getElementById('url').value.trim(), email=document.getElementById('email').value.trim();
    var err=document.getElementById('err'); err.style.display='none';
    if(url && !/^https?:\\/\\//i.test(url)) url='https://'+url;
    if(!url || !email){ err.textContent='Please enter your website and email.'; err.style.display='block'; return; }
    go.disabled=true; go.textContent='Starting...';
    fetch('${opts.baseUrl}/api/onboard-demo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({siteUrl:url,email:email})})
      .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d};});})
      .then(function(res){
        if(res.ok && res.d && res.d.tenantId){ location.href='${opts.baseUrl}/demo/'+res.d.tenantId; return; }
        if(res.ok){ document.getElementById('card').innerHTML='<div class="ok"><div class="spinner"></div><h1>On it!</h1><p class="sub" style="margin-bottom:0">We are building your assistant now. We will email <strong style="color:#f1f5f9">'+email+'</strong> the moment it is ready - usually a few minutes.</p></div>'; }
        else { err.textContent=(res.d && res.d.error) || 'Something went wrong. Please try again.'; err.style.display='block'; go.disabled=false; go.textContent='Build my AI assistant'; }
      })
      .catch(function(){ err.textContent='Network error. Please try again.'; err.style.display='block'; go.disabled=false; go.textContent='Build my AI assistant'; });
  });
})();
(function(){
  var tid='${safeTid}'; if(!tid || !document.getElementById('prog-fill')) return;
  var fill=document.getElementById('prog-fill');
  var steps=[document.getElementById('ps1'),document.getElementById('ps2'),document.getElementById('ps3')];
  var perr=document.getElementById('perr');
  var t0=Date.now(); var done=false;
  function setStep(n){ for(var i=0;i<3;i++){ steps[i].className='pstep'+(i<n-1?' done':(i===n-1?' on':'')); } }
  setStep(1);
  var barTimer=setInterval(function(){
    if(done) return;
    var el=(Date.now()-t0)/1000;
    var pct=Math.min(92, 100*(1-Math.exp(-el/40)));
    fill.style.width=pct.toFixed(1)+'%';
  },600);
  function poll(){
    if(done) return;
    fetch('${opts.baseUrl}/api/tenants/'+tid+'/status')
      .then(function(r){return r.json();})
      .then(function(s){
        if(s.status==='active'){
          done=true; clearInterval(barTimer); fill.style.width='100%';
          for(var i=0;i<3;i++) steps[i].className='pstep done';
          setTimeout(function(){ location.href='${opts.baseUrl}/demo/'+tid; }, 900);
          return;
        }
        if(s.status==='error'){
          done=true; clearInterval(barTimer);
          perr.textContent='Something went wrong while reading the site. Please try again in a few minutes.';
          perr.style.display='block';
          return;
        }
        setStep(s.status==='scraping' ? 2 : 1);
        setTimeout(poll, 2500);
      })
      .catch(function(){ setTimeout(poll, 4000); });
  }
  setTimeout(poll, 1500);
})();
</script></body></html>`;
}

app.get("/demo/:tenantId", async (req, res) => {
  let tenant = getTenant(req.params.tenantId);
  // Fallback: if not found, try all tenants matching this domain pattern
  // Handles underscore/hyphen mismatch from old VPS outreach
  if (!tenant) {
    const allTenants = listTenants();
    const normalized = req.params.tenantId.replace(/[-_]/g, "").toLowerCase();
    tenant = allTenants.find((t: any) => t.id.replace(/[-_]/g, "").toLowerCase() === normalized) || null;
    if (tenant) {
      res.redirect(301, `/demo/${tenant.id}`);
      return;
    }
  }
  if (!tenant) tenant = await reconcileTenantFromR2(req.params.tenantId);
  if (!tenant || tenant.status !== "active") {
    // Not live yet -> self-serve onboarding. If it's already being built (queued/scraping),
    // show the in-progress state; otherwise offer to claim + scrape it on demand.
    const reqId = req.params.tenantId;
    const obHost = req.get("host") || "whisp.so";
    const obBase = process.env.BASE_URL || "https://" + obHost;
    const building = !!tenant && ["pending", "queued", "scraping"].includes(tenant.status);
    const guessUrl = (tenant && tenant.siteUrl) || ("https://" + reqId.replace(/_/g, "."));
    const guessBrand = (tenant && (tenant.brandName || tenant.domain)) || reqId.replace(/_/g, ".");
    res.status(building ? 200 : 404).send(buildOnboardPage({ siteUrl: guessUrl, brand: guessBrand, state: building ? "building" : "onboard", baseUrl: obBase, tenantId: tenant ? tenant.id : "" }));
    return;
  }
  const isReady = true;

  DEMO_VISITS.push({
    ts: new Date().toISOString(),
    tenantId: tenant.id,
    domain: tenant.domain,
    ip: clientIp(req),
    ref: (req.headers["referer"] || req.headers["referrer"] || "") as string,
    ua: (req.headers["user-agent"] || "").slice(0, 120),
  });
  if (DEMO_VISITS.length > DEMO_VISITS_MAX) DEMO_VISITS.shift();
  demoVisitsDirty = true;
  trackVisit(req, "demo", `/demo/${tenant.id}`, tenant.id);
  console.log(`[demo-visit] ${tenant.domain} from ${clientIp(req)}`);
  const visitIp = clientIp(req);
  // Filter scanner IPs (AWS, Azure, Google Cloud) and internal IPs
  const isScanner = /^(18\.|52\.|54\.|35\.|4\.|13\.|34\.|20\.|40\.|48\.|72\.14[45]|85\.210|135\.225|155\.117|164\.132|172\.186|217\.182)/.test(visitIp);
  const isInternal = !!req.headers["x-whisp-probe"] || (req.query as any)?.probe === "1" || (process.env.QUOTA_EXEMPT_IPS || "79.184.118.71").split(",").map((x) => x.trim()).includes(visitIp) || visitIp.startsWith("127.");
  if (!isScanner && !isInternal) {
    getEmailForTenant(tenant.id).then(email => {
      if (email) recordEvent(email, "demo_visit", { ip: visitIp });
    }).catch(() => {});
  }

  // Always use HTTPS in production (Render terminates TLS at the proxy)
  const host = req.get("host") || "website-context-dwoj.onrender.com";
  const baseUrl = process.env.BASE_URL || "https://" + host;
  const brand = tenant.brandName || tenant.domain;
  // The demo in the business's language: Polish for a .pl site or a Polish visitor (the widget follows the page's lang).
  const demoPl = /\.pl$/i.test(String(tenant.domain || "")) || /^pl\b/i.test(String(req.headers["accept-language"] || ""));

  // A/B experiment: widget start state
  const visitorIp = clientIp(req);
  const visitorId = `${visitorIp}_${tenant.id}`;
  let startExpanded = true;
  try {
    const variant = await assignVariant("widget-start-state", visitorId, tenant.id);
    startExpanded = variant === "expanded";
  } catch {}
  // Explicit override (handy for previewing a specific state): ?collapsed=1 / ?expanded=1
  if (req.query.collapsed === "1" || req.query.bar === "1") startExpanded = false;
  if (req.query.expanded === "1") startExpanded = true;

  res.send('<!DOCTYPE html>\
<html lang="' + (demoPl ? "pl" : "en") + '">\
<head>\
<meta charset="UTF-8">\
<meta name="viewport" content="width=device-width, initial-scale=1.0">\
<title>' + brand + (demoPl ? ' - czat na stronie (Whisp)' : ' - AI assistant by Whisp') + '</title>\
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png">\
<link href="/fonts/fonts.css" rel="stylesheet">\
<style>\
* { margin:0; padding:0; box-sizing:border-box; }\
html, body { height:100%; }\
body {\
  font-family:"Archivo",system-ui,sans-serif; color:#f1f5f9;\
  background-color:#0a0e1a;\
  background-image:radial-gradient(ellipse 70% 55% at 50% -12%, rgba(59,130,246,0.14), transparent 60%), radial-gradient(ellipse 45% 40% at 88% 105%, rgba(59,130,246,0.07), transparent 60%);\
  height:100vh; height:100dvh; overflow:hidden;\
  display:flex; flex-direction:column;\
}\
.demo-header {\
  flex:none; position:relative; z-index:60;\
  display:flex; align-items:center; gap:14px; padding:13px 24px;\
  background:rgba(10,14,26,0.75); border-bottom:1px solid rgba(255,255,255,0.08);\
  backdrop-filter:blur(20px) saturate(1.4); -webkit-backdrop-filter:blur(20px) saturate(1.4);\
  animation:fadeDown 0.5s ease 0.1s both;\
}\
@keyframes fadeDown { from{opacity:0;transform:translateY(-8px)} to{opacity:1;transform:translateY(0)} }\
.demo-brand { display:flex; align-items:center; gap:10px; min-width:0; }\
.demo-mark { width:26px; height:26px; flex:none; }\
.demo-name { font-size:14px; font-weight:700; color:#f1f5f9; letter-spacing:-0.01em; }\
.demo-badge { font-size:10px; font-weight:600; letter-spacing:0.1em; text-transform:uppercase; color:#3b82f6; background:rgba(59,130,246,0.1); border:1px solid rgba(59,130,246,0.25); padding:4px 10px; border-radius:999px; white-space:nowrap; }\
.demo-domain {\
  margin-left:auto; font-size:13px; color:#94a3b8;\
  background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1);\
  padding:7px 16px; border-radius:999px; max-width:320px;\
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap;\
}\
.demo-cta {\
  flex:none; display:inline-flex; align-items:center; justify-content:center;\
  min-height:40px; padding:9px 18px; background:#3b82f6; color:#fff; border:none; border-radius:10px;\
  font-family:inherit; font-size:13px; font-weight:600; cursor:pointer; text-decoration:none;\
  transition:all 0.15s ease; white-space:nowrap;\
}\
.demo-cta:hover { background:#2563eb; transform:translateY(-1px); box-shadow:0 4px 16px rgba(59,130,246,0.35); }\
.demo-body {\
  flex:1; min-height:0; position:relative; z-index:1;\
}\
.demo-bg { position:absolute; inset:0; z-index:0; background:#0d1322; animation:bgIn 0.8s ease 0.15s both; }\
@keyframes bgIn { from{opacity:0} to{opacity:1} }\
.demo-bg img { width:100%; height:100%; object-fit:cover; object-position:top; display:block; }\
.demo-fade {\
  position:absolute; left:0; right:0; bottom:0; height:32%; z-index:1; pointer-events:none;\
  background:linear-gradient(transparent, rgba(10,14,26,0.88));\
}\
.demo-bg-fallback {\
  position:absolute; inset:0; display:flex; align-items:center; justify-content:center;\
  background:linear-gradient(135deg, #0f172a 0%, #1e293b 50%, #0f172a 100%);\
}\
.demo-bg-fallback .domain {\
  font-family:"DM Serif Display",serif; font-size:clamp(28px,5vw,48px); color:rgba(255,255,255,0.08);\
  letter-spacing:0.02em;\
}\
.demo-info {\
  position:fixed; bottom:108px; left:50%; transform:translateX(-50%);\
  background:rgba(17,24,39,0.88); border:1px solid rgba(255,255,255,0.1); border-radius:16px; padding:22px 28px;\
  backdrop-filter:blur(24px) saturate(1.4); -webkit-backdrop-filter:blur(24px) saturate(1.4);\
  box-shadow:0 8px 32px rgba(0,0,0,0.35); z-index:10; text-align:center;\
  max-width:380px; width:calc(100% - 40px); animation: fadeUp 0.5s ease 1s both;\
}\
@keyframes fadeUp { from{opacity:0;transform:translateX(-50%) translateY(10px)} to{opacity:1;transform:translateX(-50%) translateY(0)} }\
.demo-info .tag { display:inline-block; font-size:10px; font-weight:700; letter-spacing:0.14em; text-transform:uppercase; color:#3b82f6; margin-bottom:8px; }\
.demo-info h3 { font-family:"DM Serif Display",serif; font-weight:400; font-size:21px; margin-bottom:6px; color:#f1f5f9; }\
.demo-info p { font-size:14px; color:#94a3b8; line-height:1.6; margin-bottom:14px; }\
.demo-info p strong { color:#f1f5f9; font-weight:600; }\
.demo-info .arrow { font-size:18px; color:#3b82f6; animation:bounce 1.5s ease infinite; margin-bottom:4px; }\
@keyframes bounce { 0%,100%{transform:translateY(0)} 50%{transform:translateY(6px)} }\
.demo-dismiss { font-size:12px; color:#64748b; cursor:pointer; border:none; background:none; font-family:inherit; padding:6px 10px; }\
.demo-dismiss:hover { color:#f1f5f9; }\
.scroll-modal {\
  display:none; position:fixed; inset:0; z-index:100000;\
  background:rgba(0,0,0,0.7); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px);\
  align-items:center; justify-content:center;\
}\
.scroll-modal.show { display:flex; }\
/* Entrance for the FLEX-CENTERED box. It must NOT reuse the demo-info fadeUp keyframe:\
   that ends on transform:translateX(-50%) (correct for demo-info, which is left:50%),\
   but here the box is already centered by the parent flexbox, so translateX(-50%)\
   shoved it half its width off-center -> off-screen on mobile. Translate Y only. */\
@keyframes scrollModalIn { from{opacity:0;transform:translateY(12px)} to{opacity:1;transform:translateY(0)} }\
.scroll-modal-box {\
  background:#111827; border:1px solid rgba(255,255,255,0.08); border-radius:16px;\
  padding:36px 32px; max-width:400px; width:calc(100% - 32px); text-align:center;\
  box-shadow:0 8px 32px rgba(0,0,0,0.35);\
  animation:scrollModalIn 0.3s ease both;\
}\
.scroll-modal-box h3 { font-family:"DM Serif Display",serif; font-weight:400; font-size:22px; color:#f1f5f9; margin-bottom:10px; }\
.scroll-modal-box p { font-size:14px; color:#94a3b8; line-height:1.6; margin-bottom:24px; }\
.scroll-modal-box p strong { color:#f1f5f9; font-weight:600; }\
.scroll-modal-cta {\
  display:inline-block; background:#3b82f6; color:#fff; font-size:14px; font-weight:600;\
  padding:13px 28px; border-radius:10px; text-decoration:none; transition:all 0.15s ease;\
}\
.scroll-modal-cta:hover { background:#2563eb; transform:translateY(-1px); box-shadow:0 4px 16px rgba(59,130,246,0.35); }\
.scroll-modal-close {\
  display:block; margin:14px auto 0; font-size:12px; color:#64748b; cursor:pointer;\
  border:none; background:none; font-family:inherit; padding:6px 10px;\
}\
.scroll-modal-close:hover { color:#f1f5f9; }\
@media(max-width:640px) {\
  .demo-header { padding:10px 14px; gap:10px; }\
  .demo-domain { display:none; }\
  .demo-badge { display:none; }\
  .demo-cta { margin-left:auto; min-height:44px; padding:10px 14px; font-size:12px; }\
  .demo-info { bottom:96px; padding:18px 20px; }\
}\
</style>\
</head>\
<body>\
<header class="demo-header">\
  <div class="demo-brand">\
    <img class="demo-mark" src="/logo.png" alt="" width="32" height="32">\
    <span class="demo-name">Whisp</span>\
    <span class="demo-badge">' + (demoPl ? 'Pokaz na żywo' : 'Live demo') + '</span>\
  </div>\
  <span class="demo-domain">' + tenant.domain + '</span>\
  <a class="demo-cta" href="/">' + (demoPl ? 'Chcę to na swojej stronie' : 'Get this for your site') + '</a>\
</header>\
<main class="demo-body">\
  <div class="demo-bg" id="demo-bg"></div>\
  <div class="demo-fade"></div>\
<script>\
(function(){\
  var bg=document.getElementById("demo-bg");\
  var img=document.createElement("img");\
  img.src="' + baseUrl + '/api/screenshot/' + tenant.id + '";\
  img.alt="Screenshot of ' + tenant.domain + '";\
  img.onerror=function(){bg.innerHTML=\'<div class="demo-bg-fallback"><span class="domain">' + tenant.domain + '</span></div>\';};\
  bg.appendChild(img);\
})();\
</script>\
  <div class="demo-info" id="demo-info">\
    <span class="tag">' + (demoPl ? 'Wypróbuj' : 'Try it out') + '</span>\
    <h3>' + (demoPl ? 'Zapytaj o cokolwiek' : 'Ask it anything') + '</h3>\
    <p>' + (demoPl ? 'Czat zna stronę <strong>' + brand + '</strong> - ofertę, ceny, kontakt. Napisz pytanie poniżej.' : 'This AI knows everything about <strong>' + brand + '</strong>. Just start typing below to ask any question.') + '</p>\
    <div class="arrow">↓</div>\
    <button class="demo-dismiss" onclick="document.getElementById(\'demo-info\').style.display=\'none\'">Dismiss</button>\
  </div>\
</main>\
<div class="scroll-modal" id="scroll-modal">\
  <div class="scroll-modal-box">\
    <h3>' + (demoPl ? 'To jest podgląd' : 'This is a preview') + '</h3>\
    <p>' + (demoPl ? 'To zrzut strony <strong>' + brand + '</strong> z czatem Whisp. Na prawdziwej stronie wstawia się go jedną linijką kodu albo wtyczką WordPress.' : 'You are viewing a screenshot of <strong>' + brand + '</strong> with an AI chat widget. To get this widget on your actual website, sign up below - it takes one line of code.') + '</p>\
    <a class="scroll-modal-cta" href="/">' + (demoPl ? 'Whisp na Twojej stronie' : 'Get Whisp for your website') + '</a>\
    <button class="scroll-modal-close" onclick="document.getElementById(\'scroll-modal\').classList.remove(\'show\')">' + (demoPl ? 'Zamknij i pisz dalej' : 'Close and keep chatting') + '</button>\
  </div>\
</div>\
<script>\
(function(){\
  var shown=false;\
  var ready=false;\
  setTimeout(function(){ready=true;},10000);\
  function showModal(){\
    if(!shown && ready){\
      var el=document.getElementById("scroll-modal");\
      if(el){shown=true;el.classList.add("show");}\
    }\
  }\
  window.addEventListener("wheel",function(e){\
    if(Math.abs(e.deltaY)>50) showModal();\
  },{passive:true});\
})();\
window.__experimentVariant="' + (startExpanded ? 'expanded' : 'collapsed') + '";\
window.__visitorId=' + JSON.stringify(visitorId).replace(/</g, '\\u003c') + ';\
window.addEventListener("load", function(){\
  var c={"tenantId":"' + tenant.id + '","apiHost":"' + baseUrl + '","brandName":"' + brand.replace(/"/g, '\\"') + '","forceTheme":"dark","startExpanded":' + startExpanded + ',"demoMode":true,"experimentVariant":"' + (startExpanded ? 'expanded' : 'collapsed') + '"};\
  window.__wctx=c;\
  var s=document.createElement("script");\
  s.src=c.apiHost+"/widget.js";\
  s.async=true;\
  document.head.appendChild(s);\
});\
</script>\
</body>\
</html>');
});

// Conversational website — warm auto-generated micro-site for a business
app.get("/site/:tenantId", (req, res) => {
  const tenant = getTenant(req.params.tenantId);
  if (!tenant) {
    res.status(404).send("<!DOCTYPE html><html><body style='font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;color:#94a3b8'><p>Site not found.</p></body></html>");
    return;
  }
  const host = req.get("host") || "whisp.so";
  const baseUrl = process.env.BASE_URL || "https://" + host;
  const editParam = String(req.query.edit || "");
  const editToken = editParam && validateEditToken(editParam) === tenant.id ? editParam : "";
  // Owner-editable page: never let a browser/edge serve a stale copy after an edit.
  res.set("Cache-Control", "no-store, must-revalidate");
  res.send(renderSitePage(tenant as any, baseUrl, editToken));
});

// Create tenant
app.post("/api/tenants", (req, res) => {
  const isAdmin = adminOk(req);
  if (!isAdmin) {
    const ip = clientIp(req);
    if (!checkSignupRate(ip)) {
      res.status(429).json({ error: "Too many signups. Try again later." });
      return;
    }
  }

  const { email } = req.body;
  let siteUrl = String(req.body.siteUrl || "").trim();
  if (!email || !siteUrl) {
    res.status(400).json({ error: "email and siteUrl are required" });
    return;
  }

  // Accept bare domains ("example.com") — normalize to https://
  if (!/^https?:\/\//i.test(siteUrl)) siteUrl = "https://" + siteUrl;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(siteUrl);
    if (!/^https?:$/.test(parsedUrl.protocol) || !parsedUrl.hostname.includes(".")) throw new Error("bad");
  } catch {
    res.status(400).json({ error: "Invalid siteUrl" });
    return;
  }

  // Check if domain already exists
  const domain = parsedUrl.hostname;
  const existing = getTenantByDomain(domain);
  if (existing) {
    res.status(409).json({ error: "A tenant for this domain already exists", tenantId: existing.id });
    return;
  }

  try {
    const tenant = createTenant(email, siteUrl);
    trackVisit(req, "signup", "/api/tenants", tenant.id);

    // Generate API key
    const apiKey = generateApiKey();

    // Generate setup token for password setup email. The address the e-mail goes to is kept with it
    // (settings.setupEmail): using the link confirms that address for password resets (password-reset.ts).
    const setupToken = randomBytes(32).toString("hex");
    updateTenant(tenant.id, { apiKey, setupToken, ...(isAdmin ? {} : { settings: { ...(tenant.settings || {}), setupEmail: String(email) } }) });

    // Render owns scraping now (the VPS pipeline is gone) — queue the on-demand
    // scrape immediately, same bounded job as the claim flow. Without this the
    // tenant sat in "pending" forever and the landing signup hung on "Scraping...".
    worker.enqueue(tenant.id, siteUrl, 15);

    // Welcome / set-password email — ONLY for genuine self-serve signups (the public,
    // non-admin path). Outreach creates tenants via the admin path (?secret=); cold
    // prospects must NOT get a "set your password" email — that's a spam-complaint /
    // sender-reputation risk and isn't an approved outreach template.
    if (!isAdmin) {
      const protocol = req.protocol || "http";
      const host = req.get("host") || `localhost:${port}`;
      const baseUrl = process.env.BASE_URL || `${protocol}://${host}`;
      sendWelcomeEmail(email, tenant.id, setupToken, baseUrl).catch((err) => {
        console.error("[create-tenant] Failed to send welcome email:", err.message);
      });
    } else {
      console.log(`[create-tenant] ${tenant.id}: admin/outreach create — welcome email skipped`);
    }

    res.status(201).json({
      tenantId: tenant.id,
      domain: tenant.domain,
      status: tenant.status,
      apiKey,
    });
  } catch (error: any) {
    console.error("[create-tenant]", error.message);
    res.status(500).json({ error: "Failed to create tenant" });
  }
});

// Self-serve demo onboarding: a visitor claims a not-yet-live site. We create the tenant,
// queue an on-demand scrape, and the worker emails them when the bot is ready (sendBotReadyEmail).
app.post("/api/onboard-demo", async (req, res) => {
  const ip = clientIp(req);
  if (!adminOk(req) && !checkSignupRate(ip)) {
    res.status(429).json({ error: "Too many requests - please try again in a few minutes." });
    return;
  }
  const { email } = req.body || {};
  let siteUrl = String((req.body || {}).siteUrl || "").trim();
  if (!siteUrl || !email) { res.status(400).json({ error: "Website and email are required." }); return; }
  if (!/^https?:\/\//i.test(siteUrl)) siteUrl = "https://" + siteUrl;
  let origin: string, domain: string;
  try { const u = new URL(siteUrl); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) throw new Error("proto"); origin = u.origin; domain = u.hostname.replace(/^www\./, ""); }
  catch { res.status(400).json({ error: "Please enter a valid website URL (https://...)." }); return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) { res.status(400).json({ error: "Please enter a valid email address." }); return; }

  // Anyone can onboard any domain: until the owner sets a password the crawl stops at ONBOARD_MAX_PAGES
  // (150); setting it starts the full crawl (setup-password).
  const MAX_PAGES = Number(process.env.ONBOARD_MAX_PAGES) || 150;
  try {
    const existing = getTenantByDomain(domain);
    if (existing) {
      if (existing.status === "active") { res.json({ ready: true, tenantId: existing.id }); return; }
      if (["pending", "queued", "scraping"].includes(existing.status)) {
        // An owner's e-mail (password set) is the login and where a reset link goes: only the owner changes it.
        // An unclaimed account's new address ends the set-password link sent to the old one (updateTenant).
        if (email && existing.email !== email && !existing.ownerPasswordHash) updateTenant(existing.id, { email });
        // No VPS pipeline anymore: a claimed pending tenant must actually be
        // enqueued HERE or the claim hangs on "building" forever. "scraping" is
        // left alone — it's either genuinely in-flight or gets reset to pending
        // (and re-enqueued) by recoverStuckJobs on next boot.
        if (existing.status !== "scraping") worker.enqueue(existing.id, existing.siteUrl || origin, MAX_PAGES);
        res.json({ building: true, tenantId: existing.id }); return;
      }
      // broken / error -> re-onboard
      updateTenant(existing.id, { ...(existing.ownerPasswordHash ? {} : { email }), status: "pending" });
      worker.enqueue(existing.id, existing.siteUrl || origin, MAX_PAGES);
      console.log(`[onboard-demo] re-queued ${existing.id} (${domain}) -> notify ${existing.ownerPasswordHash ? existing.email : email}`);
      res.json({ building: true, tenantId: existing.id }); return;
    }
    const tenant = createTenant(email, origin);
    trackVisit(req, "signup", "/api/onboard-demo", tenant.id);
    worker.enqueue(tenant.id, origin, MAX_PAGES);
    console.log(`[onboard-demo] queued scrape for ${tenant.id} (${domain}) -> notify ${email}`);
    res.status(201).json({ building: true, tenantId: tenant.id });
  } catch (e: any) {
    console.error("[onboard-demo]", e?.message || e);
    res.status(500).json({ error: "Failed to start onboarding. Please try again." });
  }
});

// ─── Interview-based onboarding (businesses with no scrapable website) ───────
// The owner is interviewed and their answers become the KB — no scrape. Public
// (a brand-new business has no password yet); IP rate-limited like signup. The
// client holds the transcript and sends it each turn (server stays stateless).
app.post("/api/interview/start", async (req, res) => {
  const ip = clientIp(req);
  if (!checkSignupRate(ip)) { res.status(429).json({ error: "Za dużo prób. Spróbuj za chwilę." }); return; }
  const businessName = String(req.body?.businessName || "").trim();
  const email = String(req.body?.email || "").trim();
  if (businessName.length < 2) { res.status(400).json({ error: "Podaj nazwę firmy." }); return; }
  try {
    const tenant = createManualTenant(email, businessName);
    trackVisit(req, "signup", "/api/interview/start", tenant.id);
    const step = await nextInterviewQuestion(businessName, []);
    // The interview's key: only whoever started it can feed (and so overwrite) this tenant's knowledge.
    res.status(201).json({ tenantId: tenant.id, token: mintEditToken(tenant.id), businessName: tenant.brandName, question: step.question || "Czym zajmuje się Twoja firma i co oferujecie klientom?" });
  } catch (e: any) {
    console.error(`[interview/start] ${e?.message}`);
    res.status(500).json({ error: "Nie udało się rozpocząć onboardingu." });
  }
});

const interviewRate = new Map<string, { count: number; resetAt: number }>();
// Expired windows go, like the other per-IP counters (without this every IP stayed until a restart).
setInterval(() => { const now = Date.now(); for (const [k, e] of interviewRate) if (now > e.resetAt) interviewRate.delete(k); }, 600000);
app.post("/api/interview/message", async (req, res) => {
  // Only the interview's own key (from /api/interview/start) - without it anyone could overwrite any
  // business's knowledge and site card (open until 2026-10-29).
  const tenantId = validateEditToken(String(req.body?.token || req.get("x-edit-token") || ""));
  const tenant = tenantId && tenantId === String(req.body?.tenantId || "") ? getTenant(tenantId) : null;
  if (!tenant) { res.status(403).json({ error: "Nie znaleziono sesji onboardingu." }); return; }
  const ip = clientIp(req), now = Date.now();
  const r = interviewRate.get(ip);
  if (!r || now > r.resetAt) interviewRate.set(ip, { count: 1, resetAt: now + 3600_000 });
  else if (++r.count > 60) { res.status(429).json({ error: "Za dużo prób. Spróbuj za chwilę." }); return; }
  const rawTurns: any[] = Array.isArray(req.body?.transcript) ? req.body.transcript : [];
  const transcript: InterviewTurn[] = rawTurns
    .filter((m) => m && (m.role === "assistant" || m.role === "user") && typeof m.content === "string")
    .map((m) => ({ role: m.role as "assistant" | "user", content: String(m.content).slice(0, 2000) }))
    .slice(-40);
  const name = tenant.brandName || tenant.id;
  try {
    const step = await nextInterviewQuestion(name, transcript);
    if (!step.done) { res.json({ done: false, question: step.question }); return; }

    // Interview complete — synthesize the KB + micro-site card, embed, store, activate.
    const kb = await synthesizeKB(name, transcript);
    const chunks = kb.chunks;
    if (chunks.length === 0) { res.json({ done: false, question: "Doprecyzuj jeszcze, co dokładnie oferujecie i jak można się z Wami skontaktować?" }); return; }
    const store = new CloudflareVectorizeStore({ tenantId: tenant.id });
    const provider = bgeProvider();
    let added = 0;
    for (let i = 0; i < chunks.length; i += 32) {
      const batch = chunks.slice(i, i + 32);
      const vectors = await provider.embed(batch.map((c) => `${c.title}\n\n${c.content}`));
      const entries = batch.map((c, j) => ({
        id: "manual_" + createHash("md5").update(tenant.id + "|" + c.title + "|" + (i + j) + "|" + randomBytes(4).toString("hex")).digest("hex").slice(0, 24),
        vector: vectors[j],
        content: c.content,
        metadata: { title: c.title.slice(0, 200), url: "", type: "manual", headingHierarchy: [] as string[] },
      }));
      await store.upsert(entries);
      added += entries.length;
    }
    // Auto-generated micro-site: KB sections become visible info, plus tagline + suggestions.
    const siteCard = {
      tagline: kb.tagline || undefined,
      eyebrow: kb.eyebrow || undefined,
      phone: kb.phone || undefined,
      suggestions: kb.suggestions,
      sections: chunks.map((c) => ({ label: c.title, text: c.content })),
    };
    updateTenant(tenant.id, { status: "active", chunksCount: added, settings: { ...(tenant.settings || {}), siteCard } });
    console.log(`[interview] ${tenant.id}: built KB from interview -> ${added} chunks + micro-site`);
    const editUrl = `/site/${tenant.id}?edit=${mintEditToken(tenant.id)}`;
    res.json({ done: true, tenantId: tenant.id, chunksAdded: added, botUrl: `/demo/${tenant.id}`, siteUrl: `/site/${tenant.id}`, editUrl });
  } catch (e: any) {
    console.error(`[interview/message] ${tenant.id}: ${e?.message}`);
    res.status(500).json({ error: "Coś poszło nie tak. Spróbuj jeszcze raz." });
  }
});

// Diagnostic: tests THIS server's (Render's) email path — the same RESEND_API_KEY + FROM
// the bot-ready email uses — so we can tell whether a missing/wrong Render key is why the
// onboarding callback email never arrives (the worker swallows the Resend error).
app.post("/api/admin/email-diag", async (req, res) => {
  if (!ADMIN_SECRET || (req.query.secret as string) !== ADMIN_SECRET) { res.status(403).json({ error: "Forbidden" }); return; }
  const to = (req.query.to as string) || OWNER_EMAIL;
  const from = process.env.EMAIL_FROM || "Jakub <jakub@whisp.so>";
  const key = process.env.RESEND_API_KEY || "";
  const diag: any = { resendKeySet: !!key, keyLen: key.length, from, baseUrl: process.env.BASE_URL || "(unset)" };
  if (!key) { res.json({ ...diag, sent: false, reason: "RESEND_API_KEY is NOT set on Render" }); return; }
  try {
    // Replicate the bot-ready send shape (from + replyTo) to catch payload-level rejections too.
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, replyTo: "jakub@whisp.so", subject: "Whisp Render email diagnostic", html: "<p>If you received this, Render's email path works.</p>" }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await r.text();
    res.json({ ...diag, sent: r.ok, status: r.status, resendResponse: body.slice(0, 240) });
  } catch (e: any) { res.json({ ...diag, sent: false, error: e?.message || String(e) }); }
});

// Admin: re-scrape a specific list of tenant ids (e.g. the "active but no data" demos).
// Queues each on the worker so they get real vectors + the canonical facts.
app.post("/api/admin/rescrape-list", (req, res) => {
  if (!ADMIN_SECRET || (req.query.secret as string) !== ADMIN_SECRET) { res.status(403).json({ error: "Forbidden" }); return; }
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length) { res.status(400).json({ error: "ids[] required" }); return; }
  // Behind new sign-ups in the queue; a live bot keeps answering from its last scrape meanwhile (setting it
  // "pending" took it offline for hours). maxPages: the crawl's ceiling (small sites stop earlier).
  const maxPages = Math.min(150, Math.max(1, Number(req.body?.maxPages) || 15));
  const queued: string[] = [];
  for (const id of ids.slice(0, 300)) {
    const t = getTenant(id);
    if (!t) continue;
    worker.enqueue(id, t.siteUrl || `https://${t.domain}`, maxPages);
    tenantManager.evictTenant(id);
    queued.push(id);
  }
  console.log(`[rescrape-list] queued ${queued.length} tenant(s), up to ${maxPages} pages each`);
  res.json({ queued: queued.length, ids: queued, maxPages });
});

// Admin: mirror every disk-only file on this server to R2 now (before moving the server; afterwards each save mirrors itself).
app.post("/api/admin/disk-mirror-all", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const { readdirSync } = await import("fs");
  const files = [DEMO_VISITS_PATH, voiceSuppressionPath, voiceRepliesPath, unsubPath,
    ...readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => resolve(DATA_DIR, d.name, "context_notes.json"))].filter((f) => existsSync(f));
  for (const f of files) await mirror(f);
  res.json({ mirrored: files.map((f) => f.slice(DATA_DIR.length + 1)) });
});

// A bot that is used again after a long time is re-scraped in the background (the visitor is answered from
// what it has): the fleet is refreshed where it matters instead of all 1,070 bots at once (2026-11-01).
// At most once a day per bot on this instance; behind new sign-ups in the queue.
const REFRESH_AFTER_DAYS = Number(process.env.REFRESH_AFTER_DAYS) || 30;
const refreshAsked = new Map<string, number>();
function refreshIfStale(t: { id: string; lastScrapedAt?: string | null; siteUrl?: string | null; domain: string }) {
  const last = Date.parse(t.lastScrapedAt || "");
  if (Number.isFinite(last) && Date.now() - last < REFRESH_AFTER_DAYS * 86400_000) return;
  if (Date.now() - (refreshAsked.get(t.id) || 0) < 86400_000) return;
  refreshAsked.set(t.id, Date.now());
  if (refreshAsked.size > 5000) refreshAsked.delete(refreshAsked.keys().next().value!);
  console.log(`[refresh] ${t.id}: last scrape ${t.lastScrapedAt || "unknown"} - re-scrape queued`);
  worker.enqueue(t.id, t.siteUrl || `https://${t.domain}`, 150);
}

// Admin: hand a demo (made by a seller through /claim, or by outreach) over to its owner - the owner said yes
// on a call and gave their e-mail. Only while nobody has set a password (no takeover of a claimed account).
// The owner gets the existing welcome / set-password e-mail with a new setup token (the old link and the apiKey
// end with the new address - updateTenant). The address is kept with the link (settings.setupEmail): using the
// link confirms it for password resets (password-reset.ts).
app.post("/api/admin/handover", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const tenantId = String(req.body?.tenantId || "");
  const email = String(req.body?.email || "").trim().toLowerCase();
  const t = getTenant(tenantId);
  if (!t) { res.status(404).json({ error: "Tenant not found" }); return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) { res.status(400).json({ error: "valid email required" }); return; }
  if ((t as any).ownerPasswordHash) { res.status(409).json({ error: "The account already has an owner (password set)" }); return; }
  const setupToken = randomBytes(32).toString("hex");
  updateTenant(t.id, { email, setupToken, settings: { ...(t.settings || {}), setupEmail: email } });
  const baseUrl = process.env.BASE_URL || "https://whisp.so";
  await sendWelcomeEmail(email, t.id, setupToken, baseUrl);
  console.log(`[handover] ${t.id} -> ${email}`);
  res.json({ ok: true, tenantId: t.id, email });
});

// Admin: empty the scrape queue (a bulk re-scrape stopped without a deploy). Running scrapes finish.
app.post("/api/admin/scrape-queue/clear", (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  res.json({ cleared: worker.clearQueue() });
});

// Check tenant status
app.get("/api/tenants/:id/status", (req, res) => {
  const tenant = getTenant(req.params.id);
  if (!tenant) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }

  res.json({
    id: tenant.id,
    status: tenant.status,
    pagesCount: tenant.pagesCount,
    chunksCount: tenant.chunksCount,
    lastScrapedAt: tenant.lastScrapedAt,
  });
});

// Chat endpoint
// Most recent chat backend failure (BGE/Vectorize/LLM). Surfaced by /api/health-deep
// so an outage is detectable from monitoring instead of via a customer email.
let lastChatError: { tenantId: string; cause: string; msg: string; at: string } | null = null;

// Goal-driven ("agent") flows: one Jev-decided step per call (src/agent/routes.ts).
registerAgentRoutes(app, { auth: authMiddleware, onFlowsChanged: (id) => tenantManager.evictTenant(id) });
registerOfferRoutes(app, { auth: authMiddleware, onChanged: (id) => { tenantManager.evictTenant(id); reindexNetwork(id); } });

// The plan (src/billing/plan.ts): its state, Checkout, the payment checked on the way back, Stripe's portal.
app.get("/api/dashboard/billing", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId as string;
  const plan = await import("../src/billing/plan.js");
  const t = getTenant(tenantId);
  res.json({ access: await panelOpen(req, tenantId), subscribed: await plan.subscribed(tenantId).catch(() => false), exempt: t?.settings?.billingExempt === true,
    pricePln: plan.PRICE_PLN(), payments: !!plan.stripeKey(), manage: !!t?.settings?.stripeCustomer && !!plan.stripeKey() });
});
app.post("/api/dashboard/billing/checkout", authMiddleware, async (req, res) => {
  try { res.json({ url: await (await import("../src/billing/plan.js")).panelCheckout((req as any).tenantId, publicBase()) }); }
  catch (e: any) { console.warn(`[billing] checkout: ${e?.message || e}`); res.status(503).json({ error: "Payments are not available right now" }); }
});
app.post("/api/dashboard/billing/confirm", authMiddleware, async (req, res) => {
  const ok = await (await import("../src/billing/plan.js")).storePaidSession((req as any).tenantId, String(req.body?.sessionId || "")).catch(() => false);
  res.json({ access: ok });
});
app.post("/api/dashboard/billing/portal", authMiddleware, async (req, res) => {
  try { res.json({ url: await (await import("../src/billing/plan.js")).portal((req as any).tenantId, `${publicBase()}/dashboard`) }); }
  catch { res.status(404).json({ error: "No subscription" }); }
});

// Admin: rebuild the network capability index for one business or a whole network (?ecosystem=).
app.post("/api/admin/network-index", async (req, res) => {
  if (!adminOk(req)) { res.status(401).json({ error: "unauthorized" }); return; }
  const eco = String(req.query.ecosystem || ""), one = String(req.query.tenantId || "");
  const ids = one ? [one] : listTenants().filter((t: any) => t.status === "active" && ecosystemOf(t) === eco).map((t: any) => t.id);
  if (!ids.length) { res.status(400).json({ error: "tenantId or ecosystem with active members required" }); return; }
  const { indexBusiness } = await import("../src/network/capability-index.js");
  const out: Record<string, number | string> = {};
  for (const id of ids) out[id] = await indexBusiness(id).catch((e) => `error: ${(e as Error).message.slice(0, 120)}`);
  res.json({ ok: true, indexed: out });
});
registerProjectRoutes(app, { auth: authMiddleware });

/**
 * Is the widget on a site of this business? Its domain (and subdomains), its site URL, whisp.so (demo
 * pages, site cards, the dashboard) and settings.allowedOrigins. Anything else - another site, a script
 * without an Origin - still gets answers, without the costly extras.
 */
function originAllowed(origin: string, tenant: any): boolean {
  let host = "";
  try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  const bare = (h: string) => h.toLowerCase().replace(/^www\./, "");
  const own = [tenant.domain, (() => { try { return new URL(tenant.siteUrl || tenant.site_url || "").hostname; } catch { return ""; } })(), "whisp.so", "localhost", "127.0.0.1", ...(((tenant.settings || {}).allowedOrigins as string[]) || [])]
    .filter(Boolean).map((d: string) => bare(String(d).replace(/^https?:\/\//, "").split("/")[0]));
  const h = bare(host);
  return own.some((d) => h === d || h.endsWith(`.${d}`)) || host.endsWith(".onrender.com");
}

// The owner's demo pass: GET /api/admin/demo-pass?secret=<ADMIN_SECRET> sets a 90-day cookie on this
// browser (whisp.so pages: demos, site cards); its chats skip quotas and spend caps.
function demoPassToken(): string { return createHmac("sha256", ADMIN_SECRET).update("demo-pass").digest("base64url").slice(0, 32); }
function demoPassOk(req: express.Request): boolean {
  const m = String(req.headers.cookie || "").match(/(?:^|;\s*)wdemo=([A-Za-z0-9_-]+)/);
  return !!m && ADMIN_SECRET_OK && safeStrEq(m[1], demoPassToken());
}
app.get("/api/admin/demo-pass", (req, res) => {
  if (!adminOk(req)) { res.status(403).send("Forbidden"); return; }
  res.setHeader("Set-Cookie", `wdemo=${demoPassToken()}; Path=/; Max-Age=${90 * 86400}; HttpOnly; Secure; SameSite=Lax`);
  res.type("html").send('<!DOCTYPE html><meta charset="utf-8"><title>Demo pass</title><p style="font:16px sans-serif;padding:24px">Demo pass set on this browser for 90 days: chats from here skip quotas and spend caps. <a href="/">whisp.so</a></p>');
});

app.post("/api/chat", async (req, res) => {
  try {
    const { sessionId, tenantId, formState } = req.body;
    let messages = req.body.messages;
    if (!messages || !Array.isArray(messages)) {
      res.status(400).json({ error: "messages required" });
      return;
    }
    // Hard cap per request (independent of the 5mb body limit): bounds the prompt size
    // sent to the paid LLM so a single call can't be inflated into a large completion cost.
    if (messages.length > 50) {
      res.status(400).json({ error: "Too many messages" });
      return;
    }
    const totalContentBytes = messages.reduce((n: number, m: any) => n + (typeof m?.content === "string" ? m.content.length : 0), 0);
    if (totalContentBytes > 32768) {
      res.status(400).json({ error: "Message too long" });
      return;
    }
    if (!tenantId) {
      res.status(400).json({ error: "tenantId required" });
      return;
    }

    let tenant = getTenant(tenantId);
    // Fallback: try normalized ID (underscore/hyphen mismatch between VPS and Render)
    if (!tenant) {
      const allTenants = listTenants();
      const normalized = tenantId.replace(/[-_]/g, "").toLowerCase();
      tenant = allTenants.find((t: any) => t.id.replace(/[-_]/g, "").toLowerCase() === normalized) || null;
    }
    if (!tenant) tenant = await reconcileTenantFromR2(tenantId);
    if (!tenant) {
      res.status(404).json({ error: "Tenant not found" });
      return;
    }
    if (tenant.status !== "active") {
      res.status(503).json({ error: "Tenant is not ready yet", status: tenant.status });
      return;
    }
    refreshIfStale(tenant);

    const sessionKey = sessionId || `${tenantId}_default`;
    const visitorIp = clientIp(req);
    const rc = checkChatRate(sessionKey);
    // Admin-authenticated test traffic (routing / A-B evals from one machine) skips the per-IP backstop.
    const iprc = visitorIp && !adminOk(req) ? checkIpChatRate(visitorIp) : { ok: true as boolean, retry: undefined as number | undefined };
    if (!rc.ok || !iprc.ok) {
      res.status(429).json({
        error: "Rate limited",
        retryAfter: rc.retry || iprc.retry,
        message: "You're sending messages a bit fast — please wait a moment and try again.",
      });
      return;
    }

    // Abuse guards (2026-10-29), admin test traffic exempt:
    // - history: assistant turns we did not write are dropped (src/security/history-sig.ts);
    // - spend caps: over the conversation's or business's cap no costly extras, over the total the chat stops;
    // - origin: a widget on a site the business does not own (or a script) gets no costly extras either.
    const admin = adminOk(req);
    // Demos: the owner's demo pass (cookie from /api/admin/demo-pass) or an IP in QUOTA_EXEMPT_IPS skips
    // quotas and spend caps (never the history check - a forged turn is a forged turn).
    const exempt = admin || demoPassOk(req) || (process.env.QUOTA_EXEMPT_IPS || "79.184.118.71").split(",").map((x) => x.trim()).includes(visitorIp);
    if (!admin) messages = await verifiedHistory(tenant.id, sessionKey, messages);
    if (!messages.length || messages[messages.length - 1]?.role !== "user") { res.status(400).json({ error: "messages required" }); return; }
    messages = messages.map((m: any) => ({ role: m.role, content: m.content })); // the signature stays here
    const spend = exempt ? "ok" : budgetBefore(tenant.id, sessionKey);
    if (spend === "stop") { res.status(503).json({ error: "backend_unavailable", message: BACKEND_DOWN[guessLang(lastUserText(req))] }); return; }
    // Foreign = a browser on a site the business does not own (an Origin header naming it). No Origin at all
    // (server-side integrations, scripts) is not foreign - it lost the agent and the network until 2026-10-29.
    const foreign = !admin && !!req.get("origin") && !originAllowed(req.get("origin") || "", tenant);
    if (foreign) logAbuse("foreign_origin", req.get("origin") || "(none)", tenant.id, visitorIp);

    const chat = await tenantManager.getChatForTenant(tenantId);
    // A conversation handed over from another business's bot (whisp.so/h/<token>):
    // an order placed in this session is recorded as referred by that business.
    if (typeof req.body.handoff === "string") {
      const h = await getHandoff(req.body.handoff).catch(() => null);
      if (h && h.toTenant === tenantId) (chat as any).setSessionVia?.(sessionKey, { tenantId: h.fromTenant, brand: h.fromLabel, sessionKey: h.token });
    }
    // No message text in the logs (personal data); its length is enough to follow a turn.
    console.log(`[chat:${tenantId}] message (${String(messages[messages.length - 1]?.content || "").length} chars)`);

    const lastUserContent = messages[messages.length - 1]?.content || "";
    const chatIpRaw = clientIp(req);
    // Internal/probe traffic must NEVER touch prospect analytics. Two signals:
    // (1) self-test IPs, (2) an explicit X-Whisp-Probe header / ?probe=1 marker that
    // the fleet health-check + dev test scripts set (robust regardless of origin IP —
    // the health-check pings every demo and otherwise inflates chat_start/sessions).
    const isProbe = !!req.headers["x-whisp-probe"] || (req.query as any)?.probe === "1";
    const isSelfChat = isProbe || (process.env.QUOTA_EXEMPT_IPS || "79.184.118.71").split(",").map((x) => x.trim()).includes(chatIpRaw) || chatIpRaw.startsWith("127.");
    // Shared fire-and-forget logging for both the streaming and non-streaming paths.
    const logResponse = (response: any) => {
      // Single D1 writer for chat messages (logMessage -> chat_messages). Skip
      // self-chat / internal probes so they don't pollute analytics.
      if (!isSelfChat) {
        // A form answer, small talk or a blocked attempt is not "what people ask about" (intent "-", never clustered).
        logMessage(tenantId, sessionKey, "user", lastUserContent, { domain: tenant.domain, intentId: response.turnKind && response.turnKind !== "question" ? "-" : null }).catch(() => {});
        logMessage(tenantId, sessionKey, "assistant", response.message, {
          flowInvoked: response.flowSession?.flowId || null,
          navigatedTo: response.navigateTo || null,
          hadToolCall: !!(response.flowSession || response.navigateTo),
          domain: tenant.domain,
        }).catch(() => {});
      }
      if (messages.length <= 1 && !isSelfChat) {
        getEmailForTenant(tenantId).then(email => {
          if (email) recordEvent(email, "chat_start", { sessionId: sessionKey, firstMessage: lastUserContent.slice(0, 100) });
        }).catch(() => {});
        recordExperimentEvent("widget-start-state", `${chatIpRaw}_${tenantId}`, "", "chat_start", { tenantId }).catch(() => {});
      }
      // Capture gaps: either the model flagged the question as uncovered
      // ([[gap: ...]] marker / log_unknown action -> response.unknownQuestion)
      // or the grounding gate fired (grounded === false). Logged to D1
      // unknown_questions — the store the dashboard's gap view reads.
      const gapQuestion = response.unknownQuestion || (response.grounded === false ? lastUserContent.trim() : "");
      if (gapQuestion && !isSelfChat) {
        logUnknownQuestion(tenantId, gapQuestion).catch(() => {});
      }
    };

    // Streaming (SSE) path — surface the answer token-by-token for low perceived latency.
    // What answering this message took (LLM / Jev calls, time, route) - for admins
    // only (routing evals): X-Admin-Secret header.
    const usage = newTurnUsage();
    Object.assign(usage, { ip: visitorIp, tenantId: tenant.id, sessionKey, cheap: spend === "cheap" || (foreign && !exempt), exempt });
    // The turn's cost, once it is done (admin tests are not counted against the caps).
    res.on("finish", () => { if (!exempt) budgetAfter(tenant.id, sessionKey, usage.usd || 0, usage.jevIn); });
    // Admin test of the safe mode without Jev (routing evals): Jev unavailable for this request only.
    if (adminOk(req) && req.headers["x-test-no-jev"] === "1") (usage as any).noJev = true;
    if (adminOk(req) && typeof req.headers["x-test-variant"] === "string") (usage as any).variant = req.headers["x-test-variant"];
    const turnStart = Date.now();
    const traceFor = (r: any) => adminOk(req) ? { trace: { route: routeOf(r), ms: Date.now() - turnStart, ...usage } } : {};

    if (req.body.stream) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no"); // disable proxy buffering (Render)
      (res as any).flushHeaders?.();
      try {
        const full = await turnUsage.run(usage, () => chat.chatStream(messages, sessionKey, (delta) => {
          res.write(`data: ${JSON.stringify({ delta })}\n\n`);
        }, formState && typeof formState === "object" ? formState : undefined, (status) => {
          res.write(`data: ${JSON.stringify({ status })}\n\n`);
        }));
        res.write(`data: ${JSON.stringify({ done: true, message: full.message, sig: signAssistant(sessionKey, full.message || ""), sources: full.sources || [], grounded: full.grounded, navigateTo: (full as any).navigateTo || null, flowSession: (full as any).flowSession || null, partners: full.partners || null, project: full.project || null, collect: full.collect || null, ...traceFor(full) })}\n\n`);
        res.end();
        logResponse(full);
      } catch (error: any) {
        const m = String(error?.message || "");
        console.error(`[chat stream error] ${tenantId}: ${m.slice(0, 200)}`);
        lastChatError = { tenantId, cause: /OpenRouter request failed/i.test(m) ? (/\(402\)|insufficient credits/i.test(m) ? "llm-credits" : "llm-provider") : "stream-error", msg: m.slice(0, 300), at: new Date().toISOString() };
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: "backend_unavailable", message: BACKEND_DOWN[guessLang(lastUserText(req))] })}\n\n`);
          res.end();
        }
      }
      return;
    }

    {
      const response = await turnUsage.run(usage, () => chat.chat(messages, sessionKey, formState && typeof formState === "object" ? formState : undefined));
      logResponse(response);
      res.json({ ...response, sig: signAssistant(sessionKey, response.message || ""), ...traceFor(response) });
    }
  } catch (error: any) {
    const msg = String(error?.message || "");
    // Classify the failure for logs + /api/health-deep. EVERY error caught here is
    // a transient backend/provider outage, NOT missing data — so the prospect-facing
    // message stays honest and recoverable regardless of cause.
    let cause = "unknown";
    if (/HTTP 401|HTTP 403|Vectorize (query|insert) failed/i.test(msg)) cause = "vectorize/cf-token";
    else if (/BGE embedding failed/i.test(msg)) cause = "bge-embeddings";
    else if (/OpenRouter request failed/i.test(msg)) cause = /\(402\)|insufficient credits/i.test(msg) ? "llm-credits" : "llm-provider";
    console.error(`[chat error] ${req.body?.tenantId} [${cause}]: ${msg.slice(0, 300)}`);
    lastChatError = { tenantId: req.body?.tenantId || "", cause, msg: msg.slice(0, 300), at: new Date().toISOString() };
    if (!res.headersSent) {
      // Previously the default branch told the prospect "I don't have this site's
      // details indexed yet" for ANY non-token error. But BGE outages, LLM provider
      // failures (incl. OpenRouter 402 "insufficient credits"), and unknown throws
      // are infra problems on FULLY-INDEXED demos — that message wrongly blamed
      // missing data and was the literal text behind the recurring "demo not working"
      // complaints. Be honest and recoverable; the readiness gate (not this catch)
      // is what keeps genuinely-empty tenants from ever going active.
      res.status(503).json({
        error: "backend_unavailable",
        message: BACKEND_DOWN[guessLang(lastUserText(req))],
      });
    }
  }
});

// Global health check (for Render liveness). Stays SHALLOW on purpose: a backend
// outage (LLM credits, BGE) must NOT make Render kill a healthy container — the
// server is alive and should keep serving the honest "try again" message.
app.get("/api/health", (_, res) => {
  const tenants = listTenants();
  res.json({ status: "ok", tenants: tenants.length, active: tenants.filter(t => t.status === "active").length });
});

// --- Deep health + proactive monitoring --------------------------------------
// Shared by /api/health-deep AND the background monitor below. Probes every backend
// a live demo depends on (CF token/Vectorize, BGE, the LLM, R2) PLUS the LLM credit
// balance, so an outage OR an about-to-run-dry credential is caught from monitoring
// BEFORE a prospect emails "demo not working".
const LOW_BALANCE_USD = Number(process.env.LLM_LOW_BALANCE_USD || "5");

async function runDeepHealthChecks(): Promise<{ ok: boolean; lowBalance: boolean; checks: Record<string, any>; lastChatError: any; at: string }> {
  const checks: Record<string, any> = {};
  let lowBalance = false;

  // BGE embeddings
  try {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (process.env.BGE_API_KEY) h["X-API-Key"] = process.env.BGE_API_KEY;
    const r = await fetch(`${bgeBaseUrl()}/embed`, { method: "POST", headers: h, body: JSON.stringify({ texts: ["health"] }), signal: AbortSignal.timeout(8000) });
    checks.bge = { ok: r.ok, status: r.status };
  } catch (e: any) { checks.bge = { ok: false, error: String(e?.message || e).slice(0, 120) }; }

  // CF token / Vectorize (tiny query)
  try {
    await new CloudflareVectorizeStore({ tenantId: "__health__" }).search(new Array(1024).fill(0.01), 1);
    checks.vectorize = { ok: true };
  } catch (e: any) { checks.vectorize = { ok: false, error: String(e?.message || e).slice(0, 120) }; }

  // R2 reachability/auth — strict download distinguishes a real error from absence.
  try {
    const { downloadFromR2Strict } = await import("../src/storage/r2.js");
    await downloadFromR2Strict("config/cf-token");
    checks.r2 = { ok: true };
  } catch (e: any) { checks.r2 = { ok: false, error: String(e?.message || e).slice(0, 120) }; }

  // LLM provider — balance via the free /credits endpoint (proactive low-balance) and
  // the recent-chat-failure signal for a hard outage.
  try {
    const r = await fetch("https://openrouter.ai/api/v1/credits", { headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY || ""}` }, signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const d = (await r.json()) as any;
      const tc = d?.data?.total_credits, tu = d?.data?.total_usage;
      const remaining = (typeof tc === "number" && typeof tu === "number") ? Math.round((tc - tu) * 100) / 100 : null;
      const creditOutage = lastChatError?.cause === "llm-credits" && (Date.now() - new Date(lastChatError.at).getTime() < 600000);
      const empty = remaining != null && remaining <= 0;
      const low = remaining != null && remaining > 0 && remaining < LOW_BALANCE_USD;
      if (low) lowBalance = true;
      checks.llm = { ok: !creditOutage && !empty, keyReachable: true, remaining, low, recentCreditFailure: creditOutage };
    } else {
      checks.llm = { ok: false, status: r.status };
    }
  } catch (e: any) { checks.llm = { ok: false, error: String(e?.message || e).slice(0, 120) }; }

  // Browserless (scrape dependency) — informational, only when configured. A dry
  // token silently produces 0-chunk scrapes + screenshot-less demos, so surface it.
  // v2 host + /json/version (the v1 chrome.browserless.io domain and its /pressure
  // endpoint are dead). Must match BROWSERLESS_HOST default in src/scraper/fetcher.ts.
  if (process.env.BROWSERLESS_TOKEN) {
    try {
      const blHost = process.env.BROWSERLESS_HOST || "production-sfo.browserless.io";
      const r = await fetch(`https://${blHost}/json/version?token=${process.env.BROWSERLESS_TOKEN}`, { signal: AbortSignal.timeout(8000) });
      checks.browserless = { ok: r.ok, status: r.status };
    } catch (e: any) { checks.browserless = { ok: false, error: String(e?.message || e).slice(0, 120) }; }
  }

  // Serving-critical health (Browserless excluded — live chat doesn't use it).
  // Jev (the chat's checks and routing): from the last 5 minutes of real calls; with none, one tiny probe.
  // Out of credits or mostly failing = replies go out in safe mode (contact details only).
  if (process.env.JEV_API_KEY) {
    if (jevHealth().calls === 0) await jevAsk({ text: "health check" }, { q: { type: "noul", instructions: "Is `text` a health check?" } }, 4000).catch(() => null);
    checks.jev = jevHealth();
  }
  const ok = !!(checks.bge?.ok && checks.vectorize?.ok && checks.llm?.ok && checks.r2?.ok && (checks.jev?.ok ?? true));
  return { ok, lowBalance, checks, lastChatError, at: new Date().toISOString() };
}

let healthDeepCache: { at: number; body: any } | null = null;
app.get("/api/health-deep", async (req, res) => {
  let body;
  if (healthDeepCache && Date.now() - healthDeepCache.at < 60000) {
    body = healthDeepCache.body;
  } else {
    body = await runDeepHealthChecks();
    healthDeepCache = { at: Date.now(), body };
  }
  const status = body.ok ? 200 : 503;
  // Public callers get liveness only. The full payload (live LLM credit balance, backend
  // topology/IPs, internal error strings) is admin-only — otherwise it hands an attacker a
  // precise cost-drain target and infra map.
  if (!adminOk(req)) { res.status(status).json({ ok: body.ok }); return; }
  res.status(status).json(body);
});

// --- Background monitor + debounced ops alerts -------------------------------
// The whole point: learn about a dry credential / backend outage from monitoring,
// NOT from a prospect emailing "demo broken". Runs the deep checks on a timer and
// emails the owner when something is down or the LLM balance is low — debounced (the
// same problem is suppressed for 60 min) so it never spams, with one recovery note.
const OWNER_EMAIL = process.env.OWNER_EMAIL || "kubalol7982@gmail.com";
async function sendOpsAlert(subject: string, text: string): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.warn("[monitor] no RESEND_API_KEY — cannot send ops alert"); return; }
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.ALERT_FROM || "Whisp Monitor <monitor@whisp.so>", to: [OWNER_EMAIL], subject, text }),
      signal: AbortSignal.timeout(10000),
    });
    console.log(`[monitor] ops alert emailed: ${subject}`);
  } catch (e: any) { console.error(`[monitor] alert email failed: ${e?.message || e}`); }
}

setBudgetAlert((subject, text) => { void sendOpsAlert(subject, text); });

// Abuse monitor: a spike of limit hits / blocked attempts in 10 minutes alerts at once; a summary of the
// last 24 h goes out daily (~8:00 Warsaw). Unverified history turns are counted but don't alert alone
// (old cached widgets send unsigned turns for a while).
let abuseAlertedAt = 0, abuseSummaryDay = "";
setInterval(async () => {
  try {
    const { abuseSummary } = await import("../src/security/quota.js");
    const spike = (await abuseSummary(new Date(Date.now() - 10 * 60_000).toISOString())).filter((r) => r.kind !== "history_unverified");
    const total = spike.reduce((n, r) => n + Number(r.n), 0);
    if (total >= (Number(process.env.ABUSE_SPIKE_ALERT) || 60) && Date.now() - abuseAlertedAt > 60 * 60_000) {
      abuseAlertedAt = Date.now();
      await sendOpsAlert(`Whisp abuse spike: ${total} events in 10 min`, spike.map((r) => `${r.kind}: ${r.n} (${r.keys} sources; businesses: ${r.tenants || "-"})`).join("\n"));
    }
    const warsaw = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Warsaw" }));
    const today = warsaw.toISOString().slice(0, 10);
    if (warsaw.getHours() === 8 && abuseSummaryDay !== today) {
      abuseSummaryDay = today;
      // Retention (privacy policy): chats, expired projects (src/security/retention.ts), abuse events 90 days, daily counters 30 days.
      await (await import("../src/security/retention.js")).runRetention().catch((e) => console.warn(`[retention] ${e?.message || e}`));
      const { d1Query } = await import("../src/storage/conversation-store.js");
      await d1Query("DELETE FROM abuse_events WHERE at < ?", [new Date(Date.now() - 90 * 86_400_000).toISOString()]).catch(() => {});
      await d1Query("DELETE FROM usage_quota WHERE day < ?", [new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)]).catch(() => {});
      await d1Query("DELETE FROM spend_daily WHERE day < ?", [new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10)]).catch(() => {});
      const day = await abuseSummary(new Date(Date.now() - 24 * 3600_000).toISOString());
      if (day.length) await sendOpsAlert("Whisp abuse summary (last 24 h)", day.map((r) => `${r.kind}: ${r.n} (${r.keys} sources; businesses: ${r.tenants || "-"})`).join("\n"));
    }
  } catch (e: any) { console.warn(`[abuse-monitor] ${e?.message || e}`); }
}, 5 * 60_000).unref();

let lastAlertSig = "";
let lastAlertAt = 0;
let monitorWasHealthy = true;
let consecutiveBad = 0;
async function healthMonitorTick(): Promise<void> {
  try {
    const h = await runDeepHealthChecks();
    healthDeepCache = { at: Date.now(), body: h }; // warm the endpoint cache too
    // Browserless counts too: the VPS that scraped with local Playwright is gone (2026-07); onboarding on
    // Render renders JS pages through browserless, so its outage breaks new bots (docs/limits.md).
    const failing = Object.entries(h.checks).filter(([, v]: any) => v && v.ok === false).map(([k]) => k);
    const problem = !h.ok || h.lowBalance || failing.includes("browserless");
    // Require TWO consecutive bad ticks (~8 min) before alerting, so a single transient
    // probe timeout (a cold check, a momentary network blip) never fires a false
    // "DOWN" email. A real outage persists and alerts on the 2nd tick.
    consecutiveBad = problem ? consecutiveBad + 1 : 0;
    const sig = failing.sort().join(",") + (h.lowBalance ? "|lowbal" : "");
    const now = Date.now();
    if (problem && consecutiveBad >= 2) {
      if (sig !== lastAlertSig || now - lastAlertAt > 3600000) {
        lastAlertSig = sig; lastAlertAt = now; monitorWasHealthy = false;
        const subj = !h.ok
          ? `⚠️ Whisp backend DOWN: ${failing.join(", ") || "unknown"}`
          : `⚠️ Whisp LLM credits low: $${h.checks.llm?.remaining} remaining`;
        await sendOpsAlert(subj, `${subj}\n\nchecks:\n${JSON.stringify(h.checks, null, 2)}\n\nlastChatError: ${JSON.stringify(h.lastChatError)}\n\nhttps://whisp.so/api/health-deep`);
      }
    } else if (!monitorWasHealthy) {
      monitorWasHealthy = true; lastAlertSig = "";
      await sendOpsAlert("✅ Whisp backend recovered", "All health-deep checks are green again.");
    }
  } catch (e: any) { console.error(`[monitor] tick error: ${e?.message || e}`); }
}
setInterval(healthMonitorTick, 4 * 60 * 1000);

// Public onboarding stats — live queue for landing page social proof
app.get("/api/onboarding-stats", (_, res) => {
  const tenants = listTenants();
  const active = tenants.filter(t => t.status === "active" && t.chunksCount > 0);
  const scraping = tenants.filter(t => t.status === "scraping");
  const pending = tenants.filter(t => t.status === "pending");
  const queued = scraping.length + pending.length;

  const recentlyCompleted = active
    .filter(t => t.lastScrapedAt)
    .sort((a, b) => new Date(b.lastScrapedAt!).getTime() - new Date(a.lastScrapedAt!).getTime())
    .slice(0, 5)
    .map(t => ({
      domain: t.domain,
      completedAt: t.lastScrapedAt,
      pages: t.pagesCount,
    }));

  res.json({
    total: tenants.length,
    active: active.length,
    queued,
    scraping: scraping.length,
    pending: pending.length,
    recentlyCompleted,
    workerBusy: worker.isProcessing(),
  });
});

// Read-only: list active tenant ids with chunks. Used to enumerate targets for the
// canonical business-info backfill (the SQLite registry lives only here on the server).
app.get("/api/admin/active-tenant-ids", (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const ids = listTenants().filter((t) => t.status === "active" && t.chunksCount > 0).map((t) => t.id);
  res.json({ count: ids.length, ids });
});

// Admin rescrape single tenant (?maxPages=10 to limit crawl size)
// Admin: build a business's quoting model (src/pricing/build-job.ts) from its last scrape's offer pages - in the
// background (minutes; ~$0.5-1 per part with the default model). ?force=1 rebuilds unchanged pages.
app.post("/api/admin/pricing/:tenantId", (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const id = req.params.tenantId;
  if (!getTenant(id)) { res.status(404).json({ error: "Tenant not found" }); return; }
  void import("../src/pricing/build-job.js").then((m) => m.buildPricingFor(id, { force: req.query.force === "1" }))
    .then((r: any) => console.log(`[pricing] ${id}: ${"skipped" in r ? `skipped - ${r.skipped}` : `built, ${r.parts.length} part(s), $${r.costUsd.toFixed(2)}`}`))
    .catch((e) => console.warn(`[pricing] ${id}: build failed - ${e?.message || e}`));
  res.json({ ok: true, building: true });
});
app.get("/api/admin/pricing/:tenantId", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const pb = await (await import("../src/pricing/model.js")).loadPricing(req.params.tenantId);
  if (!pb) { res.status(404).json({ error: "No quoting model" }); return; }
  res.json({ tenantId: pb.tenantId, builtAt: pb.builtAt, model: pb.model, costUsd: pb.costUsd, missing: pb.missing, parts: pb.parts.map((p) => ({ items: p.catalog.items.length, shared: p.catalog.shared.map((s) => s.name), verified: p.verified })) });
});

// A quoting model built on another machine (scripts/pricing-build-local.ts), stored through this server: that
// machine's own upload of the 1.5 MB file to the storage stalled on its network (2026-11-24). Sent as
// application/octet-stream, so the JSON body parser leaves the body alone.
app.put("/api/admin/pricing/:tenantId", (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const id = req.params.tenantId;
  if (!getTenant(id)) { res.status(404).json({ error: "Tenant not found" }); return; }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (c: Buffer) => { size += c.length; if (size <= 30 * 1024 * 1024) chunks.push(c); });
  req.on("end", async () => {
    try {
      if (size > 30 * 1024 * 1024) { res.status(413).json({ error: "too large" }); return; }
      // Gzipped by the sender (the first two bytes say so): uploads over about 1 MB stalled on its network.
      let body = Buffer.concat(chunks);
      if (body[0] === 0x1f && body[1] === 0x8b) body = (await import("node:zlib")).gunzipSync(body, { maxOutputLength: 100 * 1024 * 1024 });
      const pb = JSON.parse(body.toString("utf-8"));
      if (pb?.tenantId !== id || typeof pb.hash !== "string" || !Array.isArray(pb.parts) || !pb.parts.length || !pb.parts.every((x: any) => typeof x?.code === "string" && Array.isArray(x?.catalog?.items))) { res.status(400).json({ error: "not a quoting model of this business" }); return; }
      await (await import("../src/pricing/model.js")).savePricing(pb);
      res.json({ ok: true, parts: pb.parts.length, builtAt: pb.builtAt });
    } catch (e) { res.status(500).json({ error: (e as Error).message.slice(0, 200) }); }
  });
});

app.post("/api/admin/rescrape/:tenantId", (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const tenant = getTenant(req.params.tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  const maxPages = parseInt(req.query.maxPages as string) || 20;
  const siteUrl = (req.query.siteUrl as string) || tenant.siteUrl || `https://${tenant.domain}`;
  if (!tenant.siteUrl && siteUrl) updateTenant(tenant.id, { siteUrl });
  // Render owns scraping now — this endpoint used to only flip status ("VPS
  // handles scraping") and silently never rescraped anything.
  worker.enqueuePriority(tenant.id, siteUrl, maxPages);
  tenantManager.evictTenant(tenant.id);
  res.json({ ok: true, queued: true, maxPages });
});

// Admin flush queue — stop scraping pending domains so only priority ones get scraped
app.post("/api/admin/flush-queue", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const tenants = listTenants();
  const pending = tenants.filter(t => t.status === "pending");
  for (const t of pending) {
    updateTenant(t.id, { status: "paused" });
  }
  worker.clearQueue();
  res.json({ ok: true, paused: pending.length });
});

// Admin bulk rescrape — re-enqueue all pending/error tenants
app.post("/api/admin/rescrape-all", (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const tenants = listTenants();
  const targets = tenants.filter(t => t.status === "pending" || t.status === "error" || (t.status === "active" && t.pagesCount === 0));
  // No page cap here: the pipeline crawls the whole site (ceiling SCRAPE_MAX_PAGES) - the old "10, max 50"
  // (sequential-crawl era) meant a real 50-page limit once caps of 50+ became real (docs/limits.md).
  const maxPages = parseInt(req.query.maxPages as string) || 0;
  let queued = 0;
  for (const t of targets) {
    worker.enqueue(t.id, t.siteUrl, maxPages);
    updateTenant(t.id, { status: "scraping" });
    tenantManager.evictTenant(t.id);
    queued++;
  }
  res.json({ ok: true, queued, tenants: targets.map(t => t.id) });
});

// Health check per tenant
app.get("/api/health/:tenantId", (req, res) => {
  const tenant = getTenant(req.params.tenantId);
  if (!tenant) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }

  res.json({
    status: tenant.status,
    domain: tenant.domain,
    pagesCount: tenant.pagesCount,
    chunksCount: tenant.chunksCount,
    lastScrapedAt: tenant.lastScrapedAt,
    workerProcessing: worker.isProcessing(),
    workerQueueLength: worker.getQueueLength(),
  });
});

// --- Auth routes ---

// Login
app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    res.status(400).json({ error: "email and password required" });
    return;
  }
  // Throttle online password brute force (keyed per-account, not per-proxy-IP). The key is the address as the
  // lookup below reads it (trimmed, any case): with the spaces kept, " a@b.pl" and "a@b.pl " had 10 tries each.
  if (!checkAuthAttempt(`login:${String(email).trim().toLowerCase()}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }

  // The account a reset link sets too (src/multi-tenant/password-reset.ts): the newest business with this e-mail
  // (any case) that has a password; an address without a password anywhere keeps the "not set" answer.
  const tenant = ownerByEmail(email) || listTenants().find((t) => t.email === email);
  if (!tenant) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  if (!tenant.ownerPasswordHash) {
    res.status(401).json({ error: "Password not set. Use setup-password endpoint." });
    return;
  }

  if (!verifyPassword(password, tenant.ownerPasswordHash)) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  // The owner logged in with this address: a reset link may go there (an account claimed before addresses were
  // confirmed gets it here - src/multi-tenant/password-reset.ts).
  confirmAddress(tenant);
  const token = await createSession(tenant.id);
  res.json({ token, tenantId: tenant.id });
});

// Admin-gated login: mint a dashboard session for ANY tenant (support + e2e testing).
// Requires ADMIN_SECRET — not a public backdoor. ?redirect=1 stores the token and
// opens the dashboard directly; otherwise returns { token, tenantId } as JSON.
app.get("/api/admin/login-as", async (req, res) => {
  // Constant-time and fail-closed like every admin route (was a plain !== on the query secret).
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const tenantId = ((req.query.tenantId as string) || "").trim();
  if (!tenantId) { res.status(400).json({ error: "tenantId required" }); return; }
  if (!getTenant(tenantId)) { res.status(404).json({ error: "Tenant not found" }); return; }
  const token = await createSession(tenantId, { admin: true });
  if (req.query.redirect === "1") {
    res.type("html").send('<!DOCTYPE html><meta charset="utf-8"><title>Signing in…</title><script>'
      + 'localStorage.setItem("wctx-dashboard-token",' + JSON.stringify(token) + ');'
      + 'localStorage.setItem("wctx-tenant-id",' + JSON.stringify(tenantId) + ');'
      + 'location.href="/dashboard";</script>Signing in…');
    return;
  }
  res.json({ token, tenantId });
});

// Setup password (first-time) — accepts either setup token or API key
app.post("/api/auth/setup-password", async (req, res) => {
  const { tenantId, apiKey, token: setupToken, password } = req.body;
  if (!tenantId || !password) {
    res.status(400).json({ error: "tenantId and password required" });
    return;
  }
  // Throttle brute force of the setup token / apiKey (account-takeover of unclaimed tenants).
  if (!checkAuthAttempt(`setup:${String(tenantId)}`)) {
    res.status(429).json({ error: "Too many attempts. Try again later." });
    return;
  }

  if (!apiKey && !setupToken) {
    res.status(400).json({ error: "Either apiKey or token is required" });
    return;
  }
  // Signing up from the setup page accepts the Terms and the data processing agreement (recorded below).
  if (setupToken && req.body?.termsAccepted !== true) {
    res.status(400).json({ error: "Please accept the Terms to continue." });
    return;
  }

  if (password.length < 8) {
    res.status(400).json({ error: "Password must be at least 8 characters" });
    return;
  }

  const tenant = getTenant(tenantId);
  if (!tenant) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }

  // Validate via setup token or API key
  if (setupToken) {
    if (!tenant.setupToken || !safeStrEq(tenant.setupToken, setupToken)) {
      res.status(401).json({ error: "Invalid or expired setup token" });
      return;
    }
  } else if (apiKey) {
    if (!safeStrEq(tenant.apiKey, apiKey)) {
      res.status(401).json({ error: "Invalid API key" });
      return;
    }
  }

  if (tenant.ownerPasswordHash) {
    res.status(409).json({ error: "Password already set" });
    return;
  }

  const hash = hashPassword(password);
  // Clear setup token after use; the acceptance kept with the version (date) of the Terms accepted. The link confirms
  // the address it was e-mailed to, where a reset link may then go (setupLinkMark). A password set with the apiKey
  // proves no mailbox (the key goes to whoever signs up, with any address): such an account comes after the others
  // when its address is looked up (ownerByEmail - login and reset).
  const accepted = req.body?.termsAccepted === true ? { termsAcceptedAt: new Date().toISOString(), termsVersion: process.env.TERMS_EFFECTIVE_DATE || "2026-10-31" } : {};
  const marks = { ...accepted, ...(setupToken ? setupLinkMark(tenant) : { claimedWithApiKey: true }) };
  updateTenant(tenantId, { ownerPasswordHash: hash, setupToken: null, ...(Object.keys(marks).length ? { settings: { ...(tenant.settings || {}), ...marks } } : {}) });
  // The owner has claimed it: a crawl stopped at the onboarding cap now covers the whole site.
  const onboardCap = Number(process.env.ONBOARD_MAX_PAGES) || 150;
  if (tenant.siteUrl && (tenant.pagesCount || 0) >= onboardCap && tenant.status !== "scraping") worker.enqueue(tenant.id, tenant.siteUrl, 0); // 0 = the whole site

  const sessionToken = await createSession(tenantId);
  res.json({ token: sessionToken, tenantId });
});

// "Forgot password?" (src/multi-tenant/password-reset.ts): one answer for every address, given before the account is
// looked up - neither the answer nor its timing tells whether the address has an account. Limits: docs/limits.md.
app.post("/api/auth/forgot-password", async (req, res) => {
  const email = String(req.body?.email || "").trim().slice(0, 254);
  if (!email) { res.status(400).json({ error: "email required" }); return; }
  const ip = clientIp(req);
  if (!(await bump(`pwreset:ip:${ip}`, Number(process.env.PASSWORD_RESET_PER_DAY_IP) || 20))) {
    logAbuse("password_reset_ip", `ip:${ip}`);
    res.status(429).json({ error: "Too many requests. Try again later." });
    return;
  }
  // sending: false while no reset e-mail can reach an owner (not approved yet, or a weak ADMIN_SECRET): the page then
  // names the support address instead of a link that will not come. Global, so it tells nothing about the address.
  res.json({ ok: true, minutes: resetTtlMinutes(), sending: resetsOn() });
  const lang = req.body?.lang === "pl" || req.body?.lang === "en" ? req.body.lang : "";
  // Our own address (BASE_URL) in the link, never the request's Host header.
  requestPasswordReset(email, lang, publicBase()).catch((e) => console.error(`[auth] password reset: ${e?.message || e}`));
});

const RESET_LINK_DEAD = "This link has expired or was already used. Ask for a new one on the login page.";

// The business a reset link sets a new password for, shown by the page before anything is typed: a link someone
// else asked for and passed on names that someone's business (it would log the reader into it), and a used or
// expired link says so at once. Reads only; no throttle, as below: the signature cannot be guessed.
app.post("/api/auth/reset-link", (req, res) => {
  const t = checkResetToken(String(req.body?.token || ""));
  if (!t) { res.status(401).json({ error: RESET_LINK_DEAD }); return; }
  res.json({ domain: t.domain });
});

// A new password from a reset link (works once, until it expires); every other session of the account ends.
// No attempt throttle: the 256-bit signature cannot be guessed and bcrypt runs only after a valid one.
app.post("/api/auth/reset-password", async (req, res) => {
  const token = String(req.body?.token || ""), password = String(req.body?.password || "");
  if (!token || !password) { res.status(400).json({ error: "token and password required" }); return; }
  if (password.length < 8) { res.status(400).json({ error: "Password must be at least 8 characters" }); return; }
  try {
    const r = await resetPassword(token, password);
    if (!r) { res.status(401).json({ error: RESET_LINK_DEAD }); return; }
    console.log(`[auth] ${r.tenantId}: password reset - other sessions ${r.signedOut ? "ended" : "NOT ended"}`);
    res.json(r);
  } catch (e: any) {
    console.error(`[auth] reset-password: ${e?.message || e}`);
    res.status(503).json({ error: "The new password could not be saved. Please try again." });
  }
});

// --- Auth pages ---
// Legal pages, filled from the company's details (Render env) - none is served with blanks.
// Terms (Regulamin) and its annex, the data processing agreement, are accepted at sign-up and at payment.
function legalPage(file: string, dateVar: string) {
  return (_req: express.Request, res: express.Response) => {
    const e = process.env;
    // GDPR asks for the controller's name and contact; the NIP is shown once the company has one.
    if (!e.COMPANY_NAME || !e.COMPANY_ADDRESS) { res.status(404).send("Not found"); return; }
    res.type("html").send(fillLegal(readFileSync(resolve(__dirname, `../public/${file}`), "utf8"), legalVars(e, dateVar)));
  };
}
for (const p of LEGAL_PAGES) {
  app.get([...p.routes], legalPage(p.file, p.dateVar));
  // express.static (below) also served the bare template here - unfilled ({{COMPANY_NAME}}) and without
  // the check above - as a second public copy of each page.
  app.get(`/${p.file}`, (_req, res) => res.redirect(301, p.routes[0]));
}

app.get("/auth/login", (_, res) => {
  res.sendFile(resolve(__dirname, "../public/auth/login.html"));
});

app.get("/auth/setup", (_, res) => {
  res.sendFile(resolve(__dirname, "../public/auth/setup.html"));
});

// --- Dashboard routes (require auth) ---

// Dashboard HTML (auth handled client-side via localStorage token)
app.get("/dashboard", (_, res) => {
  res.sendFile(resolve(__dirname, "../public/dashboard.html"));
});

// Interview-based onboarding for businesses with no website (FB-only, phone-only).
app.get("/build", (req, res) => {
  trackVisit(req, "page", "/build");
  res.sendFile(resolve(__dirname, "../public/build.html"));
});

// Stats
// One owner, several businesses (src/multi-tenant/sites.ts): the sites this session's owner may open, and a new
// session for one of them. Open without a subscription (PANEL_FREE): an unpaid site must not trap the owner in it.
// The owner's account is the one they logged in to: a session opened by a switch carries it (d1-auth.ts `via`), since
// the site switched to may have no password of its own - judged by itself it listed nothing, and there was no way back.
async function siteOwner(req: express.Request): Promise<{ account: ReturnType<typeof getTenant>; admin: boolean }> {
  const { sessionOrigin } = await import("../src/multi-tenant/d1-auth.js");
  const token = String(req.headers.authorization || "").slice(7);
  return { account: getTenant(sessionOrigin(token) || (req as any).tenantId), admin: token.startsWith("adm-") };
}
app.get("/api/dashboard/sites", authMiddleware, async (req, res) => {
  const { ownedSites } = await import("../src/multi-tenant/sites.js");
  const here = String((req as any).tenantId);
  const { account } = await siteOwner(req);
  const sites = account ? ownedSites(account) : [];
  // A switched session whose account no longer owns the site it is in lists nothing.
  const mine = sites.some((t) => t.id === here) ? sites : [];
  res.json({ current: here, sites: mine.map((t) => ({ tenantId: t.id, domain: t.domain, name: t.settings?.siteCard?.brand || t.brandName || t.domain, status: t.status })) });
});
app.post("/api/dashboard/switch-site", authMiddleware, async (req, res) => {
  const { maySwitch } = await import("../src/multi-tenant/sites.js");
  const here = String((req as any).tenantId);
  const { account, admin } = await siteOwner(req);
  const target = String(req.body?.tenantId || "");
  // The same answer for a site that does not exist and one that is somebody else's.
  if (!account || !target || !maySwitch(account, here) || !maySwitch(account, target)) { res.status(403).json({ error: "Not your site" }); return; }
  const token = await createSession(target, { admin, ...(target === account.id ? {} : { via: account.id }) });
  console.log(`[sites] ${account.id}: ${here} -> ${target}${admin ? " (admin session)" : ""}`);
  res.json({ token, tenantId: target });
});

app.get("/api/dashboard/stats", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  try {
    const convoStats = await getConversationStats(tenantId);
    const gaps = await getUnknownQuestions(tenantId);
    res.json({
      totalConversations: convoStats.totalConversations,
      totalToday: convoStats.totalToday,
      questionsAnswered: Math.max(0, convoStats.totalConversations - gaps.length),
      gapsFound: gaps.length,
      flowsExecuted: convoStats.flowsExecuted,
    });
  } catch { res.json({ totalConversations: 0, totalToday: 0, questionsAnswered: 0, gapsFound: 0, flowsExecuted: 0 }); }
});

// Conversations (from D1 chat_messages — persists across deploys)
app.get("/api/dashboard/conversations", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
  res.json(await getConversations(tenantId, limit));
});

// Knowledge audit (src/knowledge/audit.ts): what the assistant can't answer from the scraped site.
// Saved per tenant and shown in the panel as optional hints ("Worth adding"); its test questions are not
// customer questions, so they no longer go to the unanswered-questions list (2026-11-10).
async function runKnowledgeAudit(tenantId: string) {
  const chat = await tenantManager.getChatForTenant(tenantId);
  if (!chat) throw new Error("tenant not loaded");
  const { uploadToR2 } = await import("../src/storage/r2.js");
  const { runAndSaveAudit } = await import("../src/knowledge/audit-run.js");
  const report = await runAndSaveAudit(tenantId, () => chat.auditKnowledge(), uploadToR2);
  console.log(`[audit] ${tenantId}: ${JSON.stringify(report.summary)}`);
  return report;
}
// After every scrape: the audit on the fresh data (KNOWLEDGE_AUDIT_AFTER_SCRAPE=0 turns it off).
// A business in a network: its capability records are rebuilt after each scrape and offer change
// (src/network/capability-index.ts), so network search always sees what it offers now.
function reindexNetwork(tenantId: string): void {
  if (!ecosystemOf(getTenant(tenantId))) return;
  void import("../src/network/capability-index.js").then((m) => m.indexBusiness(tenantId))
    .then((n) => console.log(`[network-index] ${tenantId}: ${n} records`))
    .catch((e) => console.warn(`[network-index] ${tenantId}: ${(e as Error).message}`));
}
worker.onScraped = (tenantId, rescrape) => {
  reindexNetwork(tenantId);
  // The knowledge check (8 test questions) after a bot's first scrape; a re-scrape of a live bot skips it.
  if (process.env.KNOWLEDGE_AUDIT_AFTER_SCRAPE === "0" || rescrape) return;
  tenantManager.evictTenant(tenantId);
  setTimeout(() => { runKnowledgeAudit(tenantId).catch((e) => console.warn(`[audit] ${tenantId} failed: ${(e as Error).message}`)); }, 10_000);
};
// Key facts index for a tenant scraped before it existed (built after every scrape from now on).
app.post("/api/admin/facts/:tenantId", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  try {
    const { downloadTenantFile } = await import("../src/storage/r2.js");
    const buf = await downloadTenantFile(req.params.tenantId, "knowledge-catalog.json");
    if (!buf) { res.status(404).json({ error: "no catalog" }); return; }
    const { buildFactIndex } = await import("../src/knowledge/facts.js");
    const { BGEEmbeddingProvider } = await import("../src/embeddings/bge-provider.js");
    const t0 = Date.now();
    const n = await buildFactIndex(req.params.tenantId, JSON.parse(buf.toString("utf-8")), new BGEEmbeddingProvider());
    res.json({ sentences: n, ms: Date.now() - t0 });
  } catch (e) { res.status(500).json({ error: (e as Error).message }); }
});
app.post("/api/admin/audit/:tenantId", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  try { res.json(await runKnowledgeAudit(req.params.tenantId)); } catch (e) { res.status(500).json({ error: (e as Error).message }); }
});
app.get("/api/dashboard/knowledge-audit", authMiddleware, async (req, res) => {
  const { downloadTenantFile } = await import("../src/storage/r2.js");
  const tenantId = (req as any).tenantId;
  const [buf, addrBuf] = await Promise.all([
    downloadTenantFile(tenantId, "knowledge-audit.json").catch(() => null),
    downloadTenantFile(tenantId, "audit-addressed.json").catch(() => null),
  ]);
  const { auditView } = await import("../src/knowledge/audit-addressed.js");
  // With the hints the owner saved knowledge for after this report was made - shown as handled in the panel.
  res.json(auditView(buf?.toString("utf-8"), addrBuf?.toString("utf-8")));
});
// The owner saved knowledge from a "Worth adding" hint: remember its key ("<kind>.<topic>", our own list) and when.
app.post("/api/dashboard/knowledge-audit/addressed", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const { isHintKey, parseAddressed, markAddressed } = await import("../src/knowledge/audit-addressed.js");
  const key = req.body?.key;
  if (!isHintKey(key)) { res.status(400).json({ error: "unknown hint" }); return; }
  try {
    const { downloadTenantFileStrict, uploadToR2 } = await import("../src/storage/r2.js");
    const cur = parseAddressed((await downloadTenantFileStrict(tenantId, "audit-addressed.json"))?.toString("utf-8"));
    const next = markAddressed(cur, key, new Date().toISOString());
    if (!(await uploadToR2(`tenants/${tenantId}/audit-addressed.json`, JSON.stringify(next), "application/json"))) throw new Error("save failed");
    res.json({ ok: true });
  } catch (e) {
    console.warn(`[dashboard:audit-addressed] ${tenantId}: ${(e as Error).message}`);
    res.status(500).json({ error: "save failed" });
  }
});

// The inquiries and orders customers confirmed in the chat (tenants/<id>/inquiries.json, kept by recordInquiry),
// newest first - until now only e-mailed: the owners' first ask in the 2026-11-04 panel review.
app.get("/api/dashboard/inquiries", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  try {
    const { downloadFromR2 } = await import("../src/storage/r2.js");
    const buf = await downloadFromR2(`tenants/${tenantId}/inquiries.json`);
    const list: any[] = buf ? JSON.parse(buf.toString("utf-8")) : [];
    res.json(list.slice(-50).reverse().map((q) => ({ flowName: q.flowName, at: q.at, fields: q.fields || [], transcript: (q.transcript || []).slice(-16) })));
  } catch (e: any) {
    console.warn(`[dashboard:inquiries] ${tenantId}: ${e?.message || e}`);
    res.json([]);
  }
});

app.get("/api/dashboard/unknown-questions", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  res.json(await getUnknownQuestions(tenantId));
});

// Intent engine — the themes visitors most ask about (cached; ?force=1 recomputes)
app.get("/api/dashboard/intents", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  try {
    res.json(await analyzeIntents(tenantId, { force: req.query.force === "1" }));
  } catch {
    res.json({ themes: [], totalQuestions: 0, sampleSize: 0, truncated: false, analyzedAt: new Date().toISOString() });
  }
});

// Owner edits to the auto-generated micro-site (inline edit mode on /site).
// Accepts { siteCard: {...}, accentColor?, siteTheme? } — accent/theme are read
// from the top level OR from inside siteCard, whichever the client sends.
app.put("/api/dashboard/site-card", ownerAuth, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  const b = (req.body && req.body.siteCard) || {};
  const top = req.body || {};
  const str = (v: any, n: number) => (typeof v === "string" ? v.trim() : "").slice(0, n);
  const sections = Array.isArray(b.sections)
    ? b.sections.slice(0, 24).map((s: any) => ({ label: str(s?.label, 120), text: str(s?.text, 2000) })).filter((s: any) => s.label || s.text)
    : [];
  const suggestions = Array.isArray(b.suggestions)
    ? b.suggestions.slice(0, 6).map((s: any) => str(s, 160)).filter(Boolean)
    : [];
  const siteCard: any = {
    tagline: str(b.tagline, 120) || undefined,
    brand: str(b.brand, 120) || tenant.settings?.siteCard?.brand || undefined,
    eyebrow: str(b.eyebrow, 80) || undefined,
    phone: str(b.phone, 40) || undefined,
    suggestions,
    sections,
  };
  const settings = { ...(tenant.settings || {}) };
  settings.siteCard = siteCard;
  const accent = b.accentColor || top.accentColor;
  const theme = b.siteTheme || top.siteTheme;
  if (typeof accent === "string" && /^#[0-9a-fA-F]{3,8}$/.test(accent)) settings.accentColor = accent;
  if (theme === "dark" || theme === "light") settings.siteTheme = theme;
  updateTenant(tenantId, { settings });
  res.json({ ok: true });
});

// AI prompt-to-site: owner describes a change, an LLM rewrites the design spec.
// Stashes the previous state (settings.sitePrev) so a single-level undo works.
app.post("/api/dashboard/site-generate", ownerAuth, async (req, res) => {
  const tenant = getTenant((req as any).tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  const prompt = String(req.body?.prompt || "").trim();
  if (prompt.length < 2) { res.status(400).json({ error: "Opisz, co zmienić." }); return; }
  const s = tenant.settings || {};
  try {
    // Free-form HTML: the LLM rewrites the actual page (edit real markup), so
    // arbitrary edits ("remove this section", "two columns") work. Output is
    // sanitized inside generateSiteHtml; facts come from siteCard, not the model.
    const currentHtml = typeof s.siteHtml === "string" ? s.siteHtml : "";
    const { html, changeSummary } = await generateSiteHtml(s.siteCard?.brand || tenant.brandName || tenant.domain, s.siteCard || {}, currentHtml, prompt);
    if (!html || html.trim().length < 20) { res.status(502).json({ error: "Nie udało się wygenerować. Spróbuj inaczej." }); return; }
    // The model sometimes returns an unchanged page yet reports success — don't
    // save, and tell the owner honestly instead of a false "done".
    const norm = (h: string) => String(h).replace(/\s+/g, " ").trim();
    if (currentHtml && norm(html) === norm(currentHtml)) {
      res.json({ ok: true, unchanged: true, changeSummary: "Nie wykryłem zmiany - opisz dokładniej, co mam zmienić." });
      return;
    }
    const settings = { ...s };
    settings.sitePrev = { siteHtml: s.siteHtml || null, siteCard: s.siteCard || null, accentColor: s.accentColor || null, siteTheme: s.siteTheme || null };
    settings.siteHtml = html;
    updateTenant(tenant.id, { settings });
    console.log(`[site-generate] ${tenant.id}: "${prompt.slice(0, 60)}" -> ${changeSummary.slice(0, 80)}`);
    res.json({ ok: true, changeSummary });
  } catch (e: any) {
    console.error(`[site-generate] ${tenant.id}: ${e?.message}`);
    res.status(502).json({ error: "Nie udało się wygenerować. Spróbuj ponownie." });
  }
});

// Undo the last AI generation (restore settings.sitePrev).
app.post("/api/dashboard/site-revert", ownerAuth, async (req, res) => {
  const tenant = getTenant((req as any).tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  const s = tenant.settings || {};
  if (!s.sitePrev) { res.json({ ok: true, reverted: false }); return; }
  const settings = { ...s };
  settings.siteHtml = s.sitePrev.siteHtml || undefined;
  settings.siteCard = s.sitePrev.siteCard || undefined;
  settings.accentColor = s.sitePrev.accentColor || undefined;
  settings.siteTheme = s.sitePrev.siteTheme || undefined;
  delete settings.sitePrev;
  updateTenant(tenant.id, { settings });
  res.json({ ok: true, reverted: true });
});

// Context notes
app.get("/api/dashboard/context-notes", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const notesPath = resolve(__dirname, `../data/${tenantId}/context_notes.json`);
  if (!existsSync(notesPath)) { res.json([]); return; }
  res.json(JSON.parse(await readFile(notesPath, "utf-8")));
});

app.post("/api/dashboard/context-notes", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const { question, answer } = req.body;
  if (!question || !answer) { res.status(400).json({ error: "question and answer required" }); return; }

  const dir = resolve(__dirname, `../data/${tenantId}`);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const notesPath = resolve(dir, "context_notes.json");

  let notes: any[] = [];
  if (existsSync(notesPath)) notes = JSON.parse(await readFile(notesPath, "utf-8"));
  notes.push({ question, answer, addedAt: new Date().toISOString() });
  await writeFile(notesPath, JSON.stringify(notes, null, 2)); void mirror(notesPath);

  // Update the cached chat instance if it exists
  try {
    const chat = await tenantManager.getChatForTenant(tenantId);
    chat.setContextNotes(notes);
  } catch { /* tenant may not be cached yet */ }

  res.status(201).json(notes[notes.length - 1]);
});

// Owners must be able to remove a wrong/outdated note — a bad answer the bot
// keeps repeating is worse than the original gap. Index-addressed (notes have
// no ids); the dashboard passes the array index it rendered.
app.delete("/api/dashboard/context-notes/:index", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const idx = parseInt(req.params.index, 10);
  const notesPath = resolve(__dirname, `../data/${tenantId}/context_notes.json`);
  if (!existsSync(notesPath) || !Number.isInteger(idx) || idx < 0) { res.status(404).json({ error: "Not found" }); return; }
  const notes: any[] = JSON.parse(await readFile(notesPath, "utf-8"));
  if (idx >= notes.length) { res.status(404).json({ error: "Not found" }); return; }
  const [removed] = notes.splice(idx, 1);
  await writeFile(notesPath, JSON.stringify(notes, null, 2)); void mirror(notesPath);
  try {
    const chat = await tenantManager.getChatForTenant(tenantId);
    chat.setContextNotes(notes);
  } catch { /* tenant may not be cached yet */ }
  res.json({ ok: true, removed });
});

// Flows list
app.get("/api/dashboard/flows", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  res.json(await getFlows(tenantId));
});

// Flow by ID
app.get("/api/dashboard/flows/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const flowId = req.params.id as string;
  const f = await getFlow(tenantId, flowId);
  f ? res.json(f) : res.status(404).json({ error: "Not found" });
});

app.put("/api/dashboard/flows/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const flowId = req.params.id as string;
  const u = await updateFlow(tenantId, flowId, req.body);
  if (u) {
    // Reload flows in cached chat instance
    // Evict so the next chat rebuilds the instance with the current flow set.
    // (loadFlows hot-patching raced with in-flight requests and left stale
    // matcher state — a flow list that didn't reflect create/delete.)
    tenantManager.evictTenant(tenantId);
    res.json(u);
  } else {
    res.status(404).json({ error: "Not found" });
  }
});

// --- Flow recording (owner-only) -------------------------------------------
// The dashboard's "Record flow" button opens /record, which mints a short-lived
// record token bound to the owner's tenant. The bookmarklet injects recorder.js
// on the owner's own site; the recorder POSTs the captured steps here with that
// token. The LLM then names/parameterizes the flow — no metadata prompts.
// Stateless HMAC tokens — an in-memory map died on every deploy (zero-downtime
// deploys are frequent here), silently 401-ing recordings mid-session. Signed
// with ADMIN_SECRET (mandatory, strong); survives restarts and horizontal scale.
function mintRecordToken(tenantId: string): string {
  const payload = `${tenantId}.${Date.now() + 60 * 60 * 1000}`;
  const sig = createHmac("sha256", ADMIN_SECRET).update(payload).digest("hex").slice(0, 32);
  return Buffer.from(payload).toString("base64url") + "." + sig;
}
function validateRecordToken(rt: string): string | null {
  try {
    const dot = rt.lastIndexOf(".");
    if (dot <= 0) return null;
    const b64 = rt.slice(0, dot), sig = rt.slice(dot + 1);
    const payload = Buffer.from(b64, "base64url").toString();
    const expect = createHmac("sha256", ADMIN_SECRET).update(payload).digest("hex").slice(0, 32);
    if (!safeStrEq(sig, expect)) return null;
    const i = payload.lastIndexOf(".");
    const tenantId = payload.slice(0, i);
    const exp = Number(payload.slice(i + 1));
    if (!tenantId || !Number.isFinite(exp) || exp < Date.now()) return null;
    return tenantId;
  } catch { return null; }
}

// Passwordless owner edit — a signed magic-link token. Interview-onboarded owners
// never set a dashboard password, so a signed link is their way in. Same HMAC
// scheme as record tokens, longer TTL, distinct "edit:" prefix so the two kinds
// are not interchangeable.
function mintEditToken(tenantId: string): string {
  const payload = `edit:${tenantId}.${Date.now() + 30 * 24 * 60 * 60 * 1000}`;
  const sig = createHmac("sha256", ADMIN_SECRET).update(payload).digest("hex").slice(0, 32);
  return Buffer.from(payload).toString("base64url") + "." + sig;
}
function validateEditToken(token: string): string | null {
  try {
    const dot = token.lastIndexOf(".");
    if (dot <= 0) return null;
    const b64 = token.slice(0, dot), sig = token.slice(dot + 1);
    const payload = Buffer.from(b64, "base64url").toString();
    const expect = createHmac("sha256", ADMIN_SECRET).update(payload).digest("hex").slice(0, 32);
    if (!safeStrEq(sig, expect)) return null;
    if (!payload.startsWith("edit:")) return null;
    const rest = payload.slice(5);
    const i = rest.lastIndexOf(".");
    const tenantId = rest.slice(0, i);
    const exp = Number(rest.slice(i + 1));
    if (!tenantId || !Number.isFinite(exp) || exp < Date.now()) return null;
    return tenantId;
  } catch { return null; }
}
// Editor auth: a valid dashboard session OR a valid edit token (header/query).
async function ownerAuth(req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> {
  const et = String(req.headers["x-edit-token"] || req.query.edit || "");
  const t = et ? validateEditToken(et) : null;
  if (t) { (req as any).tenantId = t; next(); return; }
  await authMiddleware(req, res, next);
}

app.get("/api/dashboard/record-token", authMiddleware, (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  res.json({ tenantId, recordToken: mintRecordToken(tenantId), expiresInMinutes: 60, siteUrl: (tenant && tenant.siteUrl) || "" });
});

// Owner-panel flow list (the widget's "View flows"). Gated by the same record
// token — flow trigger phrases are owner intel, not visitor content.
app.get("/api/flows", async (req, res) => {
  const rt = String(req.query.rt || "");
  const tokenTenant = validateRecordToken(rt);
  if (!tokenTenant) { res.status(401).json({ error: "Recording session expired" }); return; }
  const flows = await getFlows(tokenTenant);
  res.json(flows.map((f) => ({ id: f.id, name: f.name, status: f.status, steps: f.steps, triggerPhrases: f.triggerPhrases })));
});

app.post("/api/flows/record", async (req, res) => {
  const rt = String(req.query.rt || req.headers["x-record-token"] || "");
  const tokenTenant = validateRecordToken(rt);
  if (!tokenTenant) {
    console.warn(`[flows] record POST rejected: invalid/expired token`);
    res.status(401).json({ error: "Recording session expired — open whisp.so/record again" });
    return;
  }
  const tenantId = tokenTenant;
  const raw = req.body || {};
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  if (rawSteps.length === 0) { res.status(400).json({ error: "No steps recorded" }); return; }
  if (rawSteps.length > 200) { res.status(400).json({ error: "Too many steps" }); return; }

  const flowId = String(raw.id || `flow_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || `flow_${Date.now()}`;
  const now = new Date().toISOString();
  // Raw fallback: recorded steps saved as a draft — visible in the dashboard even
  // if the LLM analysis fails, so a recording is never silently lost.
  const fallbackFlow = {
    id: flowId,
    name: String(raw.name || "Recorded flow (needs review)").slice(0, 120),
    description: "Automatically recorded flow — review and activate in the dashboard.",
    triggerPhrases: [],
    steps: rawSteps.map((s: any, i: number) => ({
      id: String(s.id || `step_${i}`), order: s.order ?? i, action: s.action,
      target: s.target || {}, value: s.value, description: s.description || "", timeout: s.timeout || 10000,
    })),
    requiredInputs: Array.isArray(raw.requiredInputs) ? raw.requiredInputs : [],
    createdAt: String(raw.createdAt || now), updatedAt: now, status: "draft" as const,
  };

  try {
    const or = new OpenRouterProvider({ maxTokens: 4096, temperature: 0.2 });
    const analyzed = await analyzeRecordedFlow(
      { id: flowId, steps: rawSteps, startUrl: String(raw.startUrl || req.headers.referer || ""), recordedAt: fallbackFlow.createdAt },
      { generate: async (system, prompt) => (await or.chat([{ role: "system", content: system }, { role: "user", content: prompt }])).content }
    );
    await saveFlow(tenantId, analyzed.flow);
    // Evict so the next chat rebuilds the instance with the current flow set.
    // (loadFlows hot-patching raced with in-flight requests and left stale
    // matcher state — a flow list that didn't reflect create/delete.)
    tenantManager.evictTenant(tenantId);
    console.log(`[flows] ${tenantId}: recorded + analyzed "${analyzed.flow.name}" (${analyzed.flow.steps.length} steps)`);
    res.json({ ok: true, flowId: analyzed.flow.id, name: analyzed.flow.name, status: analyzed.flow.status });
  } catch (err: any) {
    console.error(`[flows] ${tenantId}: LLM analysis failed (${err?.message}) — saving raw draft`);
    await saveFlow(tenantId, fallbackFlow as any);
    res.json({ ok: true, flowId: fallbackFlow.id, name: fallbackFlow.name, status: "draft", analysisFailed: true });
  }
});

app.get("/record", (req, res) => {
  const base = process.env.BASE_URL || "https://" + (req.get("host") || "whisp.so");
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Record a flow - Whisp</title>
<link href="/fonts/fonts.css" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#0a0e1a;color:#e7e9ee;font-family:'Archivo',-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px}
.card{width:100%;max-width:560px;background:rgba(22,24,34,0.92);border:1px solid rgba(255,255,255,0.08);border-radius:16px;padding:40px 36px;box-shadow:0 8px 32px rgba(0,0,0,0.35)}
.badge{display:inline-block;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#60a5fa;margin-bottom:18px}
h1{font-family:'DM Serif Display',Georgia,serif;font-weight:400;font-size:27px;line-height:1.25;margin:0 0 12px}
p.sub{font-size:14.5px;color:#9aa3b2;line-height:1.6;margin:0 0 24px}
ol{margin:0 0 24px;padding-left:20px;font-size:14px;color:#9aa3b2;line-height:1.8}
ol strong{color:#e7e9ee}
.bm{display:inline-block;padding:13px 22px;border-radius:10px;background:#3b82f6;color:#fff;font-weight:600;font-size:14px;text-decoration:none;cursor:grab}
.bm:hover{background:#2563eb}
.hint{font-size:12px;color:#5b6472;margin-top:10px;line-height:1.5}
textarea{width:100%;height:88px;margin-top:18px;padding:12px;border-radius:10px;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.05);color:#9aa3b2;font-family:ui-monospace,monospace;font-size:11px;resize:none}
#login,#err{display:none;text-align:center}
#login a{color:#60a5fa}
.fine{font-size:12px;color:#5b6472;margin-top:18px;border-top:1px solid rgba(255,255,255,0.08);padding-top:14px;line-height:1.6}
</style></head>
<body><div class="card">
  <div class="badge">Whisp — Flow recorder</div>
  <div id="main" style="display:none">
    <h1>Record a flow on your website</h1>
    <p class="sub">Show the assistant how something is done on your site — a booking, a contact form, an order. Do it once; the AI learns the steps, names the flow and can guide every visitor through it.</p>
    <label style="display:block;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:#7b8494;margin:0 0 7px">Page with your Whisp widget installed</label>
    <input id="site-url" type="text" inputmode="url" autocapitalize="none" spellcheck="false" style="width:100%;padding:13px 15px;border-radius:10px;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.05);color:#f1f5f9;font-family:inherit;font-size:15px;margin-bottom:14px" />
    <a class="bm" id="bm" href="#" target="_blank" rel="noopener">⏺ Open the page in recording mode</a>
    <ol style="margin-top:22px">
      <li><strong>The page opens</strong> with the widget in owner mode.</li>
      <li>Click <strong>Owner → Record a flow</strong> in the widget.</li>
      <li><strong>Perform the action</strong> (fill the form, click through), then press Stop.</li>
      <li>Done — the AI names the flow and extracts its inputs automatically.</li>
    </ol>
    <p class="fine">The recording session is valid for 60 minutes and only works for your account. Recorded flows appear in your <a href="/dashboard" style="color:#60a5fa">dashboard</a>.</p>
  </div>
  <div id="login">
    <h1>Log in first</h1>
    <p class="sub">Recording is owner-only. <a href="/auth/login">Log in to your dashboard</a>, then come back here.</p>
  </div>
  <div id="err">
    <h1>Session expired</h1>
    <p class="sub"><a href="/auth/login">Log in again</a> and reopen this page.</p>
  </div>
</div>
<script>
(function(){
  var token = localStorage.getItem('wctx-dashboard-token');
  if (!token) { document.getElementById('login').style.display = 'block'; return; }
  fetch('${base}/api/dashboard/record-token', { headers: { 'Authorization': 'Bearer ' + token } })
    .then(function(r){ if (!r.ok) throw new Error('auth'); return r.json(); })
    .then(function(d){
      var input = document.getElementById('site-url');
      input.value = d.siteUrl || '';
      function buildHref(){
        var u = (input.value || '').trim();
        if (!u) return '#';
        if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
        return u + (u.indexOf('?') === -1 ? '?' : '&') + 'wctx-owner=true&wctx_rt=' + encodeURIComponent(d.recordToken);
      }
      var bm = document.getElementById('bm');
      bm.setAttribute('href', buildHref());
      input.addEventListener('input', function(){ bm.setAttribute('href', buildHref()); });
      document.getElementById('main').style.display = 'block';
    })
    .catch(function(){ document.getElementById('err').style.display = 'block'; });
})();
</script></body></html>`);
});

app.delete("/api/dashboard/flows/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const flowId = req.params.id as string;
  if (await deleteFlow(tenantId, flowId)) {
    // Evict so the next chat rebuilds the instance with the current flow set.
    // (loadFlows hot-patching raced with in-flight requests and left stale
    // matcher state — a flow list that didn't reflect create/delete.)
    tenantManager.evictTenant(tenantId);
    res.json({ ok: true });
  } else {
    res.status(404).json({ error: "Not found" });
  }
});

// Rescrape
// Widget settings (startExpanded, theme, etc.)
app.get("/api/dashboard/widget-settings", authMiddleware, (req, res) => {
  const tenant = getTenant((req as any).tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  const settings = tenant.settings || {};
  res.json({
    startExpanded: settings.startExpanded || false,
    forceTheme: settings.forceTheme || "auto",
    brandName: settings.brandName || tenant.brandName || "",
  });
});

app.put("/api/dashboard/widget-settings", authMiddleware, (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  // Only the widget's own keys: the whole body was merged into settings, so any logged-in business could set ecosystem
  // (join any network and get its requests), ecosystemPlan or billingExempt (privacy review, 2026-11-04), or server keys such as
  // claimedWithApiKey, which decides the account an address opens at login and reset (password-reset.ts ownerByEmail).
  const current = tenant.settings || {};
  const b = (req.body || {}) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  if (typeof b.startExpanded === "boolean") patch.startExpanded = b.startExpanded;
  if (b.forceTheme === "auto" || b.forceTheme === "light" || b.forceTheme === "dark") patch.forceTheme = b.forceTheme;
  if (typeof b.brandName === "string") patch.brandName = b.brandName.trim().slice(0, 80);
  const updated = { ...current, ...patch };
  updateTenant(tenantId, { settings: updated });
  res.json({ ok: true, settings: { startExpanded: updated.startExpanded || false, forceTheme: updated.forceTheme || "auto", brandName: updated.brandName || tenant.brandName || "" } });
});

// Clear the knowledge-gap journal (port of DELETE /api/unknown-questions from
// the single-tenant serve.ts; gaps live in D1 now).
app.delete("/api/dashboard/unknown-questions", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  await clearUnknownQuestions(tenantId);
  invalidateIntents(tenantId); // gap counts feed the intent analysis — refresh it
  res.json({ ok: true });
});

// ─── KB editing: port of the single-tenant chunk CRUD (serve.ts, f1aa79d^)
// onto Vectorize. Edit re-embeds in place (same id, same metadata); delete
// removes the vector; manual adds use a "manual_" id prefix that every bulk
// cleanup path leaves alone (see vectorize-store.deleteAll). A rescrape rebuilds
// scraped chunks from the site (edits to those don't survive it — permanent
// owner knowledge belongs in manual chunks or context notes).
app.put("/api/dashboard/chunks/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const content = String((req.body || {}).content || "").trim();
  if (!content) { res.status(400).json({ error: "content required" }); return; }
  if (content.length > 8000) { res.status(400).json({ error: "content too long (max 8000 chars)" }); return; }
  try {
    const store = new CloudflareVectorizeStore({ tenantId });
    const existing = await store.getByIds([req.params.id]);
    if (existing.length === 0) { res.status(404).json({ error: "Chunk not found" }); return; }
    const vector = (await bgeProvider().embed([content]))[0];
    await store.upsert([{ id: req.params.id, vector, content, metadata: existing[0].metadata as Record<string, unknown> }]);
    res.json({ ok: true, id: req.params.id });
  } catch (e: any) {
    console.error(`[chunks] PUT failed for ${tenantId}: ${e?.message}`);
    res.status(500).json({ error: "Failed to update chunk" });
  }
});

app.delete("/api/dashboard/chunks/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  try {
    const store = new CloudflareVectorizeStore({ tenantId });
    await store.delete([req.params.id]);
    res.json({ ok: true });
  } catch (e: any) {
    console.error(`[chunks] DELETE failed for ${tenantId}: ${e?.message}`);
    res.status(500).json({ error: "Failed to delete chunk" });
  }
});

app.post("/api/dashboard/chunks", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const { content, title, url } = req.body || {};
  const text = String(content || "").trim();
  if (!text) { res.status(400).json({ error: "content required" }); return; }
  if (text.length > 8000) { res.status(400).json({ error: "content too long (max 8000 chars)" }); return; }
  try {
    const id = "manual_" + createHash("md5").update(text + "|" + randomBytes(6).toString("hex")).digest("hex").slice(0, 24);
    const store = new CloudflareVectorizeStore({ tenantId });
    const vector = (await bgeProvider().embed([title ? `${title}\n\n${text}` : text]))[0];
    await store.upsert([{
      id, vector, content: text,
      metadata: { title: String(title || "Manual entry").slice(0, 200), url: String(url || ""), type: "manual", headingHierarchy: [] },
    }]);
    res.status(201).json({ ok: true, id });
  } catch (e: any) {
    console.error(`[chunks] POST failed for ${tenantId}: ${e?.message}`);
    res.status(500).json({ error: "Failed to add chunk" });
  }
});

// Upload a document (PDF / XLSX / CSV / DOCX / TXT / MD) into the knowledge base.
// Extracts text, splits into blocks, embeds each, and stores them as "manual_"
// chunks (immune to rescrape cleanup, like typed manual entries). Raw binary
// body; filename via ?filename= (Content-Type is a hint).
app.post("/api/dashboard/knowledge-file", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const filename = String(req.query.filename || (req.headers["x-filename"] as string) || "upload").slice(0, 200);
  const MAX_UPLOAD = 15 * 1024 * 1024; // 15MB
  // Each upload costs reading (vision / embeddings): UPLOADS_PER_DAY per business (default 100).
  if (!(await (await import("../src/security/quota.js")).bump(`upload:${(req as any).tenantId}`, Number(process.env.UPLOADS_PER_DAY) || 100))) { res.status(429).json({ error: "Too many uploads today - try again tomorrow.", code: "uploads_quota" }); return; }
  const parts: Buffer[] = [];
  let size = 0, tooBig = false;
  req.on("data", (c: Buffer) => {
    size += c.length;
    if (size > MAX_UPLOAD) { tooBig = true; return; }
    parts.push(c);
  });
  req.on("end", async () => {
    if (tooBig) { res.status(413).json({ error: "File too large (max 15MB)", code: "file_too_large" }); return; }
    const buffer = Buffer.concat(parts);
    if (buffer.length === 0) { res.status(400).json({ error: "Empty file", code: "file_empty" }); return; }
    try {
      let kind: string, blocks: string[], charCount: number;
      if (isImageUpload(filename, req.headers["content-type"])) {
        // Photo of a menu / price list / sign — transcribe via the vision model.
        const img = await extractImage(buffer, filename, req.headers["content-type"]);
        kind = "image"; blocks = imageTextToBlocks(img.text); charCount = img.charCount;
      } else {
        ({ kind, blocks, charCount } = await extractFile(buffer, filename, req.headers["content-type"]));
      }
      if (blocks.length === 0) {
        res.status(422).json({ error: "No readable text found (blurry photo, scanned-image PDF, or empty document)", code: "file_no_text" });
        return;
      }
      const store = new CloudflareVectorizeStore({ tenantId });
      const baseTitle = filename.replace(/\.[a-z0-9]+$/i, "").slice(0, 160);
      // Embed in batches; store each block as its own manual chunk.
      const provider = bgeProvider();
      const B = 32;
      let added = 0;
      for (let i = 0; i < blocks.length; i += B) {
        const batch = blocks.slice(i, i + B);
        const vectors = await provider.embed(batch.map((b) => `${baseTitle}\n\n${b}`));
        const entries = batch.map((content, j) => ({
          id: "manual_" + createHash("md5").update(filename + "|" + (i + j) + "|" + content.slice(0, 40) + "|" + randomBytes(4).toString("hex")).digest("hex").slice(0, 24),
          vector: vectors[j],
          content,
          metadata: { title: `${baseTitle} (${kind.toUpperCase()})`.slice(0, 200), url: "", type: "manual", headingHierarchy: [] as string[] },
        }));
        await store.upsert(entries);
        added += entries.length;
      }
      console.log(`[knowledge-file] ${tenantId}: ${filename} (${kind}, ${charCount} chars) -> ${added} chunks`);
      res.status(201).json({ ok: true, kind, added, filename: baseTitle });
    } catch (e: any) {
      console.error(`[knowledge-file] ${tenantId}: ${e?.message}`);
      res.status(400).json({ error: e?.message || "Could not process file" });
    }
  });
  req.on("error", () => { if (!res.headersSent) res.status(400).json({ error: "Upload failed" }); });
});

app.post("/api/dashboard/rescrape", authMiddleware, (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }

  const maxPages = parseInt(req.body.maxPages) || 20;
  worker.enqueue(tenantId, tenant.siteUrl, maxPages);

  res.json({ ok: true, message: "Rescrape job queued" });
});

// Turn extracted content blocks into ~1500-char text chunks for embedding.
function pageBlockText(b: any): string {
  if (b?.type === "list" && Array.isArray(b.items)) return (b.content ? b.content + "\n" : "") + b.items.map((i: string) => `- ${i}`).join("\n");
  if (b?.type === "table" && Array.isArray(b.rows)) return (b.content ? b.content + "\n" : "") + b.rows.map((r: string[]) => r.join(" | ")).join("\n");
  return b?.content || "";
}
function pageToChunks(blocks: any[], maxChars = 1500): string[] {
  const out: string[] = [];
  let buf = "";
  for (const b of blocks || []) {
    const t = pageBlockText(b).trim();
    if (!t) continue;
    if (buf && buf.length + t.length + 2 > maxChars) { out.push(buf); buf = ""; }
    buf = buf ? buf + "\n\n" + t : t;
    if (buf.length >= maxChars) { out.push(buf); buf = ""; }
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter((c) => c.length > 20);
}

// Import a single web page (blog post, article, any URL, any domain) into the KB.
// Reuses the scraper's fetch (static -> browserless fallback) + extractor, then
// stores as "manual_" chunks like the file upload. Login-walled platforms
// (Facebook/Instagram/etc.) are rejected with a copy-paste hint — they serve
// bots an empty JS shell, so there is genuinely nothing to extract.
const BLOCKED_HOSTS = /(^|\.)(facebook|fb|instagram|linkedin|twitter|x|tiktok)\.com$/i;
app.post("/api/dashboard/scrape-url", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  let url = String(req.body?.url || "").trim();
  if (!url) { res.status(400).json({ error: "No URL provided" }); return; }
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { res.status(400).json({ error: "That doesn't look like a valid URL.", code: "url_invalid" }); return; }
  if (BLOCKED_HOSTS.test(host)) {
    res.status(422).json({ error: "This platform blocks scraping behind a login wall, so there's nothing to read. Copy the text and add it as a document or a manual entry instead.", code: "url_login_wall" });
    return;
  }
  try {
    const fetchResult = await fetchPage(url, { timeout: 20000 });
    if (fetchResult.statusCode >= 400) { res.status(422).json({ error: `The page returned ${fetchResult.statusCode} — it may be private or gone.`, code: "url_status", status: fetchResult.statusCode }); return; }
    const page = extractPage(fetchResult);
    const chunks = pageToChunks(page.content);
    if (chunks.length === 0) { res.status(422).json({ error: "No readable text found there (the page may be login-walled, image-only, or script-rendered).", code: "url_no_text" }); return; }
    const store = new CloudflareVectorizeStore({ tenantId });
    const baseTitle = (page.title || host).slice(0, 160);
    const provider = bgeProvider();
    const B = 32;
    let added = 0;
    for (let i = 0; i < chunks.length; i += B) {
      const batch = chunks.slice(i, i + B);
      const vectors = await provider.embed(batch.map((c) => `${baseTitle}\n\n${c}`));
      const entries = batch.map((content, j) => ({
        id: "manual_" + createHash("md5").update(url + "|" + (i + j) + "|" + content.slice(0, 40) + "|" + randomBytes(4).toString("hex")).digest("hex").slice(0, 24),
        vector: vectors[j],
        content,
        metadata: { title: `${baseTitle} (URL)`.slice(0, 200), url: fetchResult.finalUrl, type: "manual", headingHierarchy: [] as string[] },
      }));
      await store.upsert(entries);
      added += entries.length;
    }
    console.log(`[scrape-url] ${tenantId}: ${url} (${fetchResult.renderMethod}) -> ${added} chunks`);
    res.status(201).json({ ok: true, url: fetchResult.finalUrl, title: baseTitle, added });
  } catch (e: any) {
    console.error(`[scrape-url] ${tenantId}: ${e?.message}`);
    res.status(400).json({ error: "Could not fetch that URL — check the address and that the page is public.", code: "url_fetch" });
  }
});

// Chunks
// ─── Knowledge base: visualize + edit chunks ─────────────────────────────
// Chunk CONTENT lives in Vectorize metadata, not context-meta (which only has
// the page list). So the KB tree reads the tenant's vectors directly. With a
// search term we embed it for real semantic matches; without, a fixed probe
// surfaces an arbitrary slice (capped at topK 100).
function bgeProvider() {
  return new BGEEmbeddingProvider({
    host: process.env.BGE_HOST,
    port: process.env.BGE_PORT ? parseInt(process.env.BGE_PORT) : undefined,
  });
}
async function adjustChunkCount(tenantId: string, delta: number) {
  try {
    const metaPath = resolve(__dirname, `../data/${tenantId}/context-meta.json`);
    if (!existsSync(metaPath)) return;
    const meta = JSON.parse(await readFile(metaPath, "utf-8"));
    meta.chunksCount = Math.max(0, (meta.chunksCount || 0) + delta);
    await writeFile(metaPath, JSON.stringify(meta, null, 2));
  } catch { /* best effort — viz still works off Vectorize */ }
}

app.get("/api/dashboard/chunks", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const search = ((req.query.search as string) || "").trim();
  const store = new CloudflareVectorizeStore({ tenantId });

  // Vectorize caps topK at 20 when returnMetadata="all" (error 40025) — the old
  // single search(vec, 100) here ALWAYS 400'd, so the KB browser showed "No
  // knowledge yet" next to a real count. Search path: relevance-ranked top 20
  // (cap-legal). Browse path: two-step — id probe without metadata (topK 100
  // allowed), then hydrate metadata via get_by_ids.
  let results: any[] = [];
  try {
    if (search) {
      const queryVec = (await bgeProvider().embed([search]))[0];
      results = await store.search(queryVec, 20);
    } else {
      const idHits = await store.searchIds(new Array(1024).fill(0.01), 100);
      results = await store.getByIds(idHits);
    }
  } catch (e: any) {
    console.error(`[dashboard:chunks] ${tenantId}: ${e.message}`);
    results = [];
  }

  // Group chunks by source page (url) into the folder tree the dashboard expects.
  const byUrl = new Map<string, any>();
  for (const r of results) {
    const url = (r.metadata && r.metadata.url) || "manual://added";
    if (!byUrl.has(url)) {
      const isManual = String(url).indexOf("manual") === 0;
      byUrl.set(url, { url, title: isManual ? "Added materials" : ((r.metadata && r.metadata.title) || url), chunks: [] });
    }
    const hh = (r.metadata && r.metadata.headingHierarchy) || [];
    byUrl.get(url).chunks.push({
      id: r.id,
      heading: Array.isArray(hh) && hh.length ? hh[hh.length - 1] : ((r.metadata && r.metadata.title) || ""),
      type: (r.metadata && r.metadata.type) || "content",
      content: r.content || "",
    });
  }

  // Authoritative total comes from context-meta (the Vectorize query caps at 100).
  let total = results.length;
  try {
    const metaPath = resolve(__dirname, `../data/${tenantId}/context-meta.json`);
    if (existsSync(metaPath)) total = JSON.parse(await readFile(metaPath, "utf-8")).chunksCount || results.length;
  } catch { /* ignore */ }

  res.json({ total, pages: Array.from(byUrl.values()), truncated: results.length >= 100 });
});

// Upload a free-text knowledge chunk. Embeds it and upserts into Vectorize so the
// bot retrieves it like any scraped chunk. Deliberately NOT tracked in
// vector-ids.json, so a re-scrape's orphan cleanup leaves it alone (owner-added
// material survives re-scrapes).
app.post("/api/chunks", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const content = ((req.body && req.body.content) || "").toString().trim();
  const title = (((req.body && req.body.title) || "").toString().trim()) || "Added material";
  if (!content) { res.status(400).json({ error: "content required" }); return; }
  if (content.length > 20000) { res.status(400).json({ error: "content too long (max 20000 chars)" }); return; }
  try {
    const vec = (await bgeProvider().embed([title + "\n\n" + content]))[0];
    const id = "manual-" + createHash("sha256").update(content).digest("hex").slice(0, 16);
    await new CloudflareVectorizeStore({ tenantId }).upsert([{
      id, vector: vec, content,
      metadata: { title, url: "manual://added", type: "manual", headingHierarchy: [title] },
    }]);
    await adjustChunkCount(tenantId, +1);
    try { tenantManager.evictTenant(tenantId); } catch { /* not cached */ }
    res.status(201).json({ id, ok: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Edit a chunk's content (re-embed + overwrite the same id).
app.put("/api/chunks/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const id = req.params.id;
  const content = ((req.body && req.body.content) || "").toString().trim();
  if (!content) { res.status(400).json({ error: "content required" }); return; }
  if (content.length > 20000) { res.status(400).json({ error: "content too long" }); return; }
  try {
    const vec = (await bgeProvider().embed([content]))[0];
    await new CloudflareVectorizeStore({ tenantId }).upsert([{
      id, vector: vec, content,
      metadata: { title: "", url: "manual://added", type: "edited", headingHierarchy: [] },
    }]);
    try { tenantManager.evictTenant(tenantId); } catch { /* not cached */ }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// Delete a chunk.
app.delete("/api/chunks/:id", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const id = req.params.id;
  try {
    await new CloudflareVectorizeStore({ tenantId }).delete([id]);
    await adjustChunkCount(tenantId, -1);
    try { tenantManager.evictTenant(tenantId); } catch { /* not cached */ }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// ─── Analytics endpoints ─────────────────────────────────────────────────

// First messages people send (entry intent)
app.get("/api/dashboard/analytics/first-messages", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
  res.json(await getFirstMessages(tenantId, limit));
});

// Intent breakdown (question, action_request, greeting, complaint, etc.)
app.get("/api/dashboard/analytics/intents", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  res.json(await getIntentBreakdown(tenantId));
});

// Top questions asked
app.get("/api/dashboard/analytics/top-questions", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
  res.json(await getTopQuestions(tenantId, limit));
});

// Raw messages (filterable)
app.get("/api/dashboard/analytics/messages", authMiddleware, async (req, res) => {
  const tenantId = (req as any).tenantId;
  const limit = Math.min(parseInt(req.query.limit as string) || 100, 500);
  const role = req.query.role as "user" | "assistant" | undefined;
  const sessionId = req.query.sessionId as string | undefined;
  res.json(await getMessages(tenantId, { limit, role, sessionId }));
});

// Embed code
app.get("/api/dashboard/embed-code", authMiddleware, (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  if (!tenant) { res.status(404).json({ error: "Tenant not found" }); return; }

  // Render terminates TLS at the proxy, so req.protocol reads "http" — which made
  // the embed snippet load http://whisp.so/widget.js and get mixed-content-blocked
  // on every https customer site. Prefer BASE_URL; never emit http for non-local.
  const host = req.get("host") || `localhost:${port}`;
  const baseUrl = process.env.BASE_URL
    || (host.startsWith("localhost") ? `http://${host}` : `https://${host}`);

  const embedCode = `<script>
(function() {
  var s = document.createElement('script');
  s.src = '${baseUrl}/widget.js';
  s.setAttribute('data-tenant-id', '${tenantId}');
  s.setAttribute('data-api-url', '${baseUrl}');
  document.head.appendChild(s);
})();
</script>`;

  // siteUrl/domain/brandName drive the dashboard's "Open site" link + header title
  // (it previously linked apiUrl — i.e. whisp.so — instead of the tenant's site).
  res.json({
    embedCode,
    tenantId,
    apiUrl: baseUrl,
    siteUrl: tenant.siteUrl || (tenant.domain ? `https://${tenant.domain}` : null),
    domain: tenant.domain || null,
    brandName: (tenant as any).brandName || null,
  });
});

// ─── Meta Channel Webhook Routes ────────────────────────────────────────────

// GET — Meta webhook verification (hub.challenge echo)
app.get("/api/webhooks/meta/:tenantId", (req, res) => {
  const tenant = getTenant(req.params.tenantId);
  if (!tenant) {
    res.status(404).send("Not found");
    return;
  }

  const settings = tenant.settings || {};
  const channelConfig = settings.channels as MetaChannelConfig | undefined;
  if (!channelConfig) {
    res.status(404).send("No channel config");
    return;
  }

  // Try to find a matching verify token across all configured platforms
  const verifyToken = getVerifyToken(channelConfig);
  if (!verifyToken) {
    res.status(404).send("No verify token configured");
    return;
  }

  const challenge = verifyWebhook(req.query, verifyToken);
  if (challenge) {
    console.log(`[meta-webhook] Verified webhook for tenant ${req.params.tenantId}`);
    res.status(200).send(challenge);
  } else {
    res.status(403).send("Verification failed");
  }
});

// POST — Receive messages from WhatsApp/Messenger/Instagram
app.post("/api/webhooks/meta/:tenantId", (req, res) => {
  const tenantId = req.params.tenantId;
  // Meta signs each event with the app secret (X-Hub-Signature-256); unsigned or forged events could
  // make the bot reply to anyone (accepted unchecked until 2026-10-29). No secret configured = refused.
  const appSecret = process.env.META_APP_SECRET || "";
  const sig = String(req.get("x-hub-signature-256") || "");
  const expected = appSecret ? "sha256=" + createHmac("sha256", appSecret).update((req as any).rawBody || Buffer.alloc(0)).digest("hex") : "";
  if (!expected || !safeStrEq(sig, expected)) { console.warn(`[meta-webhook:${tenantId}] rejected: bad or missing signature`); res.status(401).send("bad signature"); return; }

  // Always respond 200 immediately — Meta requires a response within 5 seconds
  res.status(200).send("EVENT_RECEIVED");

  // Process the webhook asynchronously
  processMetaWebhook(tenantId, req.body).catch((err) => {
    console.error(`[meta-webhook:${tenantId}] Error processing webhook:`, err.message);
  });
});

async function processMetaWebhook(tenantId: string, body: any): Promise<void> {
  const tenant = getTenant(tenantId);
  if (!tenant || tenant.status !== "active") {
    console.warn(`[meta-webhook:${tenantId}] Tenant not found or not active`);
    return;
  }

  const settings = tenant.settings || {};
  const channelConfig = settings.channels as MetaChannelConfig | undefined;
  if (!channelConfig) {
    console.warn(`[meta-webhook:${tenantId}] No channel config for tenant`);
    return;
  }

  // Detect which platform sent the message
  const platform = detectPlatform(body);
  if (!platform) {
    console.warn(`[meta-webhook:${tenantId}] Could not detect platform from payload`);
    return;
  }

  // Extract the message
  const extracted = extractMessage(platform, body);
  if (!extracted) {
    // Not a text message (could be status update, read receipt, etc.) — ignore silently
    return;
  }

  const { senderId, text, messageId } = extracted;
  const sessionKey = ChannelSessionStore.buildKey(platform, senderId);

  console.log(`[meta-webhook:${tenantId}:${platform}] Message from ${senderId}: "${text.slice(0, 60)}"`);

  try {
    // Add user message to session history and get full conversation
    const messages = channelSessions.addUserMessage(sessionKey, text);

    // Get chat instance for this tenant
    const chat = await tenantManager.getChatForTenant(tenantId);

    // Generate response
    const response = await chat.chat(messages, sessionKey);

    // Store assistant response in session
    channelSessions.addAssistantMessage(sessionKey, response.message);

    // Send reply via Graph API
    await sendReply(platform, channelConfig, senderId, response.message);

    // Log the conversation
    logMessage(tenantId, sessionKey, "user", text).catch(() => {});
    logMessage(tenantId, sessionKey, "assistant", response.message, {
      flowInvoked: response.flowSession?.flowId || null,
      navigatedTo: response.navigateTo || null,
      hadToolCall: !!(response.flowSession || response.navigateTo),
    }).catch(() => {});

    console.log(`[meta-webhook:${tenantId}:${platform}] Replied to ${senderId}`);
  } catch (err: any) {
    console.error(`[meta-webhook:${tenantId}:${platform}] Failed to process message:`, err.message);

    // Try to send a fallback error message to the user
    try {
      await sendReply(
        platform,
        channelConfig,
        senderId,
        "Sorry, I'm having trouble right now. Please try again in a moment."
      );
    } catch {
      // If even the error message fails, just log it
      console.error(`[meta-webhook:${tenantId}:${platform}] Failed to send error message`);
    }
  }
}

// ─── Dashboard Channel Config Endpoints ─────────────────────────────────────

// GET — Retrieve current channel configuration
app.get("/api/dashboard/channels", authMiddleware, (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  if (!tenant) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }

  const settings = tenant.settings || {};
  const channels = settings.channels || {};

  // Return config but redact access tokens for security
  const redacted = redactChannelConfig(channels as MetaChannelConfig);

  res.json({
    channels: redacted,
    webhookUrl: `${process.env.BASE_URL || `https://${req.get("host")}`}/api/webhooks/meta/${tenantId}`,
  });
});

// PUT — Save channel configuration
app.put("/api/dashboard/channels", authMiddleware, (req, res) => {
  const tenantId = (req as any).tenantId;
  const tenant = getTenant(tenantId);
  if (!tenant) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }

  const channelConfig = req.body as MetaChannelConfig;

  // Validate the configuration
  const validation = validateConfig(channelConfig);
  if (!validation.valid) {
    res.status(400).json({ error: "Invalid channel configuration", details: validation.errors });
    return;
  }

  // Merge into existing settings
  const settings = tenant.settings || {};
  settings.channels = channelConfig;

  updateTenant(tenantId, { settings });

  console.log(`[channels:${tenantId}] Channel config updated`);

  res.json({
    ok: true,
    channels: redactChannelConfig(channelConfig),
    webhookUrl: `${process.env.BASE_URL || `https://${req.get("host")}`}/api/webhooks/meta/${tenantId}`,
  });
});

/**
 * Redact access tokens in channel config for safe display.
 * Shows only last 4 characters of tokens.
 */
function redactChannelConfig(config: MetaChannelConfig): any {
  const redact = (token: string | undefined) =>
    token ? `****${token.slice(-4)}` : undefined;

  const result: any = {};

  if (config.whatsapp) {
    result.whatsapp = {
      phoneNumberId: config.whatsapp.phoneNumberId,
      accessToken: redact(config.whatsapp.accessToken),
      verifyToken: config.whatsapp.verifyToken, // verify tokens are not secret
    };
  }

  if (config.messenger) {
    result.messenger = {
      pageId: config.messenger.pageId,
      pageAccessToken: redact(config.messenger.pageAccessToken),
      verifyToken: config.messenger.verifyToken,
    };
  }

  if (config.instagram) {
    result.instagram = {
      accountId: config.instagram.accountId,
      pageAccessToken: redact(config.instagram.pageAccessToken),
      verifyToken: config.instagram.verifyToken,
    };
  }

  return result;
}

// Admin conversations — view chats across all or specific tenants
app.get("/api/admin/conversations", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const tenantId = req.query.tenant as string | undefined;
  const limit = Math.min(parseInt(req.query.n as string) || 20, 100);

  if (tenantId) {
    const convos = await getConversations(tenantId, limit);
    res.json({ tenant: tenantId, conversations: convos });
    return;
  }

  // Recent conversations across all tenants
  const tenants = listTenants().filter((t: any) => t.status === "active" && t.chunksCount > 0);
  const all: any[] = [];
  for (const t of tenants) {
    try {
      const convos = await getConversations(t.id, 5);
      for (const c of convos) all.push({ ...c, tenantId: t.id, domain: t.domain });
    } catch {}
  }
  all.sort((a, b) => new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime());
  res.json({ total: all.length, conversations: all.slice(0, limit) });
});

// Admin full conversation messages
app.get("/api/admin/messages", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const tenantId = req.query.tenant as string;
  const sessionId = req.query.session as string | undefined;
  const limit = Math.min(parseInt(req.query.n as string) || 200, 1000);
  if (!tenantId) return res.status(400).json({ error: "tenant required" });

  const messages = await getMessages(tenantId, { limit });
  if (sessionId) {
    res.json(messages.filter((m: any) => m.sessionId === sessionId));
  } else {
    res.json(messages);
  }
});

// Admin update tenant (used by VPS outreach to mark tenants as active after remote scraping)
app.post("/api/admin/update-tenant/:tenantId", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  let tenant = getTenant(req.params.tenantId);
  const { status, chunksCount, pagesCount, domain, siteUrl } = req.body;
  if (!tenant && domain) {
    // Register under the REQUESTED id (which is the VPS scraper's id == the
    // Vectorize namespace). Do NOT retarget by domain to a different-id row — that
    // would mark a row 'active' whose vector namespace is empty (audit hole).
    tenant = ensureTenant(req.params.tenantId, `info@${domain}`, domain, siteUrl || `https://${domain}`);
  }
  if (!tenant) return res.status(404).json({ error: "Not found and no domain to create" });
  const updates: any = {};
  if (status) updates.status = status;
  if (chunksCount !== undefined) updates.chunksCount = chunksCount;
  if (pagesCount !== undefined) updates.pagesCount = pagesCount;
  updateTenant(tenant.id, updates);
  res.json({ ok: true, tenantId: tenant.id });
});

// Admin: a business's place in the network (src/projects/network.ts isListed, src/projects/invite.ts).
// body: { tenantIds: [...], network?: "listed" | "member", inviteEmail?: string, networkOptOut?: boolean, clearBilling?: true, billingExempt?: boolean, billingExemptAddress?: boolean }
// "listed" = in the network from its public data, nobody runs it; "member" (default) = it has joined.
// Admin (support / tests): close a request's wait for other businesses now - the ones still waiting
// count as "no answer" (as at the 24 h deadline) and the customer's result is finished with what came in.
app.post("/api/admin/project/:id/settle-waiting", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const { getProject } = await import("../src/projects/store.js");
  const { settle } = await import("../src/projects/network.js");
  const p = await getProject(req.params.id).catch(() => null);
  if (!p) { res.status(404).json({ error: "not found" }); return; }
  const waiting = ((p.memory.subRequests as any[]) || []).filter((x) => x.status === "waiting");
  for (const w of waiting) await settle(w.id, "", "no_answer");
  // A result that is already there goes out now (chat log + the customer's e-mail / SMS).
  const { deliverNow } = await import("../src/projects/conversation.js");
  await deliverNow(req.params.id).catch(() => {});
  res.json({ settled: waiting.map((w) => w.tenantId) });
});
app.post("/api/admin/network-status", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const ids: string[] = Array.isArray(req.body?.tenantIds) ? req.body.tenantIds.map(String).slice(0, 1000) : [];
  const network = req.body?.network;
  if (network !== undefined && network !== "listed" && network !== "member") return res.status(400).json({ error: "network must be listed or member" });
  const updated: string[] = [], missing: string[] = [];
  for (const id of ids) {
    const t = getTenant(id);
    if (!t) { missing.push(id); continue; }
    const settings = { ...(t.settings || {}) };
    if (network === "listed") settings.network = "listed"; else if (network === "member") delete settings.network;
    if (typeof req.body?.inviteEmail === "string") { const e = req.body.inviteEmail.trim(); if (e) settings.inviteEmail = e.slice(0, 200); else delete settings.inviteEmail; }
    if (typeof req.body?.networkOptOut === "boolean") { if (req.body.networkOptOut) settings.networkOptOut = true; else delete settings.networkOptOut; }
    if (req.body?.clearBilling === true) { delete settings.stripeCustomer; delete settings.stripeSubscription; }
    // The panel without a subscription (support, pilots, accounts from before the paid panel - src/billing/plan.ts).
    // The same for every site of this one's address (src/multi-tenant/sites.ts addressPlan).
    if (typeof req.body?.billingExemptAddress === "boolean") { if (req.body.billingExemptAddress) settings.billingExemptAddress = true; else delete settings.billingExemptAddress; }
    if (typeof req.body?.billingExempt === "boolean") { if (req.body.billingExempt) settings.billingExempt = true; else delete settings.billingExempt; }
    updateTenant(id, { settings });
    tenantManager.evictTenant(id);
    updated.push(id);
  }
  res.json({ ok: true, updated, missing });
});

// Admin: put tenants into an ecosystem (settings.ecosystem). Within an ecosystem,
// a question one bot can't answer is broadcast to the others (src/ecosystem/ask.ts).
// body: { ecosystem: "warszawa-budowlanka", tenantIds: [...] } - ecosystem "" removes them.
app.post("/api/admin/ecosystem", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const ecosystem = String(req.body?.ecosystem ?? "").trim().slice(0, 60);
  const ids: string[] = Array.isArray(req.body?.tenantIds) ? req.body.tenantIds.map(String).slice(0, 1000) : [];
  const updated: string[] = [], missing: string[] = [];
  for (const id of ids) {
    const t = getTenant(id);
    if (!t) { missing.push(id); continue; }
    const settings = { ...(t.settings || {}) };
    if (ecosystem) settings.ecosystem = ecosystem; else delete settings.ecosystem;
    updateTenant(id, { settings });
    tenantManager.evictTenant(id);
    updated.push(id);
  }
  // Every member needs an in-chat order/inquiry form: customers handed over from
  // another business's bot come to order. One at a time, in the background.
  if (ecosystem) void (async () => {
    for (const id of updated) {
      try { await ensureCollectFlow(id, (x) => tenantManager.evictTenant(x)); }
      catch (e: any) { console.warn(`[ecosystem] ${id}: no inquiry form: ${e?.message || e}`); }
    }
  })();
  res.json({ ok: true, ecosystem, updated, missing });
});

// Admin: set tenants' ecosystem plan (settings.ecosystemPlan = { tier, until }).
// A paid plan only reorders businesses that already qualify on relevance
// (src/ecosystem/rank.ts). body: { tenantIds: [...], tier: "free"|"pro"|"premium", until?: ISO date }
app.post("/api/admin/ecosystem-plan", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const tier = String(req.body?.tier || "");
  if (!["free", "pro", "premium"].includes(tier)) return res.status(400).json({ error: "tier must be free, pro or premium" });
  const until = req.body?.until ? String(req.body.until) : undefined;
  if (until && Number.isNaN(Date.parse(until))) return res.status(400).json({ error: "until must be an ISO date" });
  const ids: string[] = Array.isArray(req.body?.tenantIds) ? req.body.tenantIds.map(String).slice(0, 1000) : [];
  const updated: string[] = [], missing: string[] = [];
  for (const id of ids) {
    const t = getTenant(id);
    if (!t) { missing.push(id); continue; }
    const settings = { ...(t.settings || {}) };
    if (tier === "free") delete settings.ecosystemPlan; else settings.ecosystemPlan = { tier, ...(until ? { until } : {}) };
    updateTenant(id, { settings });
    updated.push(id);
  }
  res.json({ ok: true, tier, until: until || null, updated, missing });
});

// Admin upload screenshot (from VPS scraper)
app.post("/api/admin/screenshot/:tenantId", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const safe = safeTenantDir(req.params.tenantId);
  if (!safe) { res.status(400).json({ error: "bad tenant id" }); return; }
  const tenantDir = safe.dir;
  if (!existsSync(tenantDir)) mkdirSync(tenantDir, { recursive: true });
  const screenshotPath = resolve(tenantDir, "screenshot.png");
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const buffer = Buffer.concat(chunks);
    writeFile(screenshotPath, buffer).then(() => {}).catch(() => {});
    res.json({ ok: true, size: buffer.length });
  });
});

// Admin upload file for tenant (from VPS scraper)
app.post("/api/admin/upload-file/:tenantId/:filename", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const allowed = ["context-meta.json", "business-info.json", "auto-context-notes.json"];
  if (!allowed.includes(req.params.filename)) return res.status(400).json({ error: "Not allowed" });
  const safe = safeTenantDir(req.params.tenantId);
  if (!safe) { res.status(400).json({ error: "bad tenant id" }); return; }
  const tenantDir = safe.dir;
  if (!existsSync(tenantDir)) mkdirSync(tenantDir, { recursive: true });
  const filePath = resolve(tenantDir, req.params.filename);
  if (!filePath.startsWith(tenantDir + sep)) { res.status(400).json({ error: "bad path" }); return; }
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", async () => {
    await writeFile(filePath, Buffer.concat(chunks));
    tenantManager.evictTenant(safe.id);
    res.json({ ok: true });
  });
});

// Admin: a site's pages read on another machine (scripts/crawl-to-file.ts), for a host that refuses this
// server's address. The file is stored and the business's scrape queued at once - the scrape takes the
// pages from the file in place of its own crawl (src/scraper/page-file.ts) and removes it when done.
app.post("/api/admin/crawl-file/:tenantId", async (req, res) => {
  if (!adminOk(req)) { res.status(403).json({ error: "Forbidden" }); return; }
  const safe = safeTenantDir(req.params.tenantId);
  const tenant = safe ? getTenant(safe.id) : null;
  if (!safe || !tenant) { res.status(404).json({ error: "Tenant not found" }); return; }
  const siteUrl = tenant.siteUrl || `https://${tenant.domain}`;
  const { crawlFilePath, dropCrawlFile } = await import("../src/scraper/page-file.js");
  const { createWriteStream } = await import("fs");
  const { pipeline } = await import("stream/promises");
  try {
    await pipeline(req, createWriteStream(crawlFilePath(safe.id)));
  } catch (e) {
    await dropCrawlFile(safe.id);
    res.status(400).json({ error: `upload failed: ${(e as Error).message}` }); return;
  }
  console.log(`[crawl-file] ${safe.id}: pages received, scrape queued`);
  worker.enqueuePriority(safe.id, siteUrl, 0);
  tenantManager.evictTenant(safe.id);
  res.json({ ok: true, queued: true });
});

// Resend webhook (delivery, open, click, bounce events)
function resendSignatureOk(req: express.Request): boolean {
  const secret = process.env.RESEND_WEBHOOK_SECRET || "";
  const id = String(req.get("svix-id") || ""), ts = String(req.get("svix-timestamp") || ""), sigs = String(req.get("svix-signature") || "");
  if (!secret || !id || !ts || !sigs || Math.abs(Date.now() / 1000 - Number(ts)) > 600) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${((req as any).rawBody || Buffer.alloc(0)).toString("utf8")}`).digest("base64");
  return sigs.split(" ").some((p) => safeStrEq(p.split(",")[1] || "", expected));
}

app.post("/api/webhooks/resend", async (req, res) => {
  // Resend signs with Svix (svix-id / svix-timestamp / svix-signature, secret RESEND_WEBHOOK_SECRET):
  // forged bounce/complaint events could unsubscribe anyone (accepted unchecked until 2026-10-29).
  if (!resendSignatureOk(req)) { console.warn("[resend-webhook] rejected: bad or missing signature"); res.status(401).send("bad signature"); return; }
  const { type, data } = req.body || {};
  const email = data?.to?.[0] || data?.email;
  if (email && type) {
    recordEmailEvent(email, type, data?.email_id).catch(() => {});
  }
  res.status(200).send("OK");
});

// ============================================================================
// Voice outreach (Twilio) — call businesses, play a recorded pitch, capture
// call-backs and SMS replies. Companion runner: scripts/voice-outreach.ts
// ============================================================================
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || "";
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || "";
const VOICE_FORWARD_TO = process.env.VOICE_FORWARD_TO || ""; // user's cell for call-back forwarding

// Do-not-call list — numbers that texted STOP or were added manually. Mirrors the
// UNSUBSCRIBED email pattern below. The voice-outreach runner pulls this via
// GET /api/voice/suppression before each batch so STOP opt-outs stop future calls.
const VOICE_SUPPRESSION = new Set<string>();
const voiceSuppressionPath = resolve(__dirname, "../data/voice-suppression.json");
try { (JSON.parse(require("fs").readFileSync(voiceSuppressionPath, "utf-8")) as string[]).forEach(n => VOICE_SUPPRESSION.add(n)); } catch {}
function saveVoiceSuppression() { writeFile(voiceSuppressionPath, JSON.stringify([...VOICE_SUPPRESSION], null, 2)).then(() => mirror(voiceSuppressionPath)).catch(() => {}); }
// The same list stops customers' SMS (result ready, new offer): they come from this number too.
setStoppedNumbers(() => VOICE_SUPPRESSION);

const voiceRepliesPath = resolve(__dirname, "../data/voice-replies.json");

function xmlEscape(s: string): string {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// Validate Twilio's X-Twilio-Signature so these public endpoints can't be abused.
// Algorithm: HMAC-SHA1(authToken, fullUrl + sorted(POST params concatenated)) -> base64.
function validateTwilio(req: express.Request): boolean {
  if (!TWILIO_AUTH_TOKEN) return false; // fail closed until configured
  const sig = req.get("X-Twilio-Signature");
  if (!sig) return false;
  const base = (process.env.PUBLIC_BASE_URL || ("https://" + req.get("host") || "")).replace(/\/$/, "");
  const url = base + req.originalUrl;
  const params = (req.body && typeof req.body === "object") ? req.body : {};
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join("");
  const expected = createHmac("sha1", TWILIO_AUTH_TOKEN).update(Buffer.from(data, "utf-8")).digest("base64");
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// TwiML the call executes: play the recorded pitch, then hang up. The recording
// itself asks the prospect to call back or text. ?audio=<file> selects which mp3
// under public/voice/ to play (defaults to whisp-pitch-pl.mp3).
app.all("/api/voice/twiml", (req, res) => {
  if (!validateTwilio(req)) { res.status(403).send("Forbidden"); return; }
  const raw = (req.query.audio as string) || "whisp-pitch-pl.mp3";
  const audio = raw.replace(/[^a-zA-Z0-9._-]/g, ""); // prevent path traversal
  const base = (process.env.PUBLIC_BASE_URL || ("https://" + req.get("host"))).replace(/\/$/, "");
  const audioUrl = `${base}/voice/${audio}`;
  res.setHeader("Content-Type", "text/xml");
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Play>${xmlEscape(audioUrl)}</Play>\n  <Hangup/>\n</Response>`);
});

// Live voice bot (Twilio ConversationRelay): Twilio does Polish STT+TTS+turn-taking and
// connects to our WebSocket (/api/voice/relay), which streams answers from the tenant chat.
// Query overrides (?tenantId / ?tts / ?voice) let you A/B a voice without a redeploy.
app.all("/api/voice/relay-twiml", (req, res) => {
  if (!validateTwilio(req)) { res.status(403).send("Forbidden"); return; }
  const wsUrl = `wss://${req.get("host")}/api/voice/relay`;
  const tenantId = (((req.query.tenantId as string) || process.env.VOICE_BOT_TENANT || "")).replace(/[^a-zA-Z0-9_-]/g, "");
  // ElevenLabs by default (Twilio bills it inside ConversationRelay - no separate account).
  // Male voice (ElevenLabs premade "Adam") on turbo_v2_5, which speaks Polish; Twilio lists only
  // one (female) pl-PL voice, W0sqKm1Sfw1EzlCH14FQ. Format: <voiceId>-<model>-<speed>_<stability>_<similarity>;
  // speed 1.05 (1.0 dragged, 1.08+ too fast on calls), stability 0.3 for livelier intonation.
  const ttsProvider = (((req.query.tts as string) || process.env.VOICE_TTS_PROVIDER || "ElevenLabs")).replace(/[^a-zA-Z]/g, "");
  const defaultVoice = ttsProvider.toLowerCase() === "elevenlabs" ? "pNInz6obpgDQGcFmaJgB-turbo_v2_5-1.05_0.3_0.8" : "";
  const voice = (((req.query.voice as string) || process.env.VOICE_TTS_VOICE || defaultVoice)).replace(/[^a-zA-Z0-9._-]/g, "");
  // Contact-database context for the callee: name + short description. With it the bot skips
  // "czym się zajmujesz?" and role-plays their own reception straight away.
  const clip = (v: unknown, n: number) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
  const company = clip(req.query.company || (tenantId ? getTenant(tenantId)?.brandName : ""), 80);
  const business = clip(req.query.business, 300);
  // We place the call, so "W czym mogę pomóc?" was backwards - state why we call and ask for a minute.
  const greeting = process.env.VOICE_GREETING || (company
    ? `Dzień dobry! Tu asystent AI firmy Whisp. Dzwonię dosłownie na minutkę w sprawie czatu na stronę ${company}. Czy to dobry moment?`
    : "Dzień dobry! Tu asystent AI firmy Whisp. Dzwonię dosłownie na minutkę w sprawie czatu na Waszą stronę internetową. Czy to dobry moment?");
  const voiceAttr = voice ? ` voice="${xmlEscape(voice)}"` : "";
  // Turn-taking knobs, query-overridable so a live call can A/B them without a redeploy.
  // ignoreBackchannel + interruptSensitivity are NOT Flux-only (the TwiML reference and the
  // background-noise guide both confirm they run on nova-3) — which matters because Flux's
  // 10 languages exclude Polish, so pl-PL is stuck on nova-3 endpointing.
  const pick = (raw: unknown, allowed: string[], fallback: string): string => {
    const v = String(raw ?? "").trim().toLowerCase();
    return allowed.includes(v) ? v : fallback;
  };
  const sensitivity = pick(req.query.sens || process.env.VOICE_INTERRUPT_SENSITIVITY, ["high", "medium", "low"], "low");
  const backchannel = pick(req.query.backchannel || process.env.VOICE_IGNORE_BACKCHANNEL, ["true", "false"], "true");
  const reportInput = pick(req.query.reportInput || process.env.VOICE_REPORT_INPUT, ["none", "dtmf", "speech", "any"], "speech");
  // "auto" (adaptive) or 600-5000ms. The old fixed 800 was a silence-based workaround for
  // dropped "tak"/"nie"; with backchannels filtered that gap should shrink — A/B ?eot=auto.
  const rawEot = String(req.query.eot || process.env.VOICE_SPEECH_TIMEOUT || "600").trim().toLowerCase();
  const speechTimeout = rawEot === "auto" ? "auto" : String(Math.min(5000, Math.max(600, parseInt(rawEot, 10) || 600)));
  const prospect = String(req.body?.To || req.body?.Called || "").replace(/[^0-9+]/g, ""); // the number we dialed → SMS target
  res.setHeader("Content-Type", "text/xml");
  // STT/turn-taking tuning: ignoreBackchannel drops "mhm"/"aha"/"no dobra" so affirmations
  // stop cutting the agent off mid-sentence (the main "turn-taking feels bad" cause);
  // interruptSensitivity=low stops room noise registering as barge-in; speechTimeout is the
  // end-of-speech gap (down from a fixed 800); reportInputDuringAgentSpeech=speech is KEPT
  // so a reply spoken over the greeting still lands; events=speaker-events gives us
  // agentSpeaking/clientSpeaking transitions to actually measure turn latency.
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Connect>\n    <ConversationRelay url="${xmlEscape(wsUrl)}" welcomeGreeting="${xmlEscape(greeting)}" language="pl-PL" transcriptionProvider="Deepgram" speechModel="nova-3-general" speechTimeout="${speechTimeout}" reportInputDuringAgentSpeech="${reportInput}" interruptible="any" interruptSensitivity="${sensitivity}" ignoreBackchannel="${backchannel}" events="speaker-events" dtmfDetection="true" hints="Whisp,Wisp,tak,nie,ok,zgoda,potwierdzam,anuluj,przyszły tydzień,jutro,pojutrze,poniedziałek,wtorek,środa,czwartek,piątek,sobota,po południu,rano,szesnasta,termin" ttsProvider="${xmlEscape(ttsProvider)}"${voiceAttr} elevenlabsTextNormalization="on">\n      <Parameter name="tenantId" value="${xmlEscape(tenantId)}"/>\n      <Parameter name="prospect" value="${xmlEscape(prospect)}"/>\n      <Parameter name="relayToken" value="${xmlEscape(mintRelayToken(prospect))}"/>\n      <Parameter name="greeting" value="${xmlEscape(greeting)}"/>\n      <Parameter name="company" value="${xmlEscape(company)}"/>\n      <Parameter name="business" value="${xmlEscape(business)}"/>\n    </ConversationRelay>\n  </Connect>\n</Response>`);
});

// ElevenLabs Agents path (experimental, alongside ConversationRelay): ElevenLabs does STT,
// turn-taking and TTS; our custom-LLM endpoint is the brain (src/voice/eleven-llm.ts).
// Custom LLM server URL to configure in the agent: https://<host>/api/voice/eleven/v1
// All three spellings: the docs do not say whether the configured URL gets "/chat/completions" appended.
app.post(["/api/voice/eleven/v1/chat/completions", "/api/voice/eleven/chat/completions", "/api/voice/eleven/v1"], elevenChatCompletions);
app.all("/api/voice/eleven-twiml", (req, res) => {
  if (!validateTwilio(req)) { res.status(403).send("Forbidden"); return; }
  elevenRegisterTwiml(req, res);
});

// Call status callbacks (StatusCallbackEvent=completed). Logged to the admin log
// ring; the runner separately polls Twilio for the authoritative per-call outcome.
app.post("/api/voice/status", (req, res) => {
  if (!validateTwilio(req)) { res.status(403).send("Forbidden"); return; }
  const { To, CallStatus, AnsweredBy, CallDuration, CallSid } = req.body || {};
  console.log(`[voice-status] ${To} status=${CallStatus} answeredBy=${AnsweredBy || "-"} dur=${CallDuration || 0}s sid=${(CallSid || "").slice(0, 10)}`);
  res.status(204).send("");
});

// Inbound SMS — a prospect replying to the campaign number. Log it, email the
// owner, and honor STOP/NIE opt-outs by adding the sender to the suppression list.
app.post("/api/voice/sms-in", (req, res) => {
  if (!validateTwilio(req)) { res.status(403).send("Forbidden"); return; }
  const from = (req.body?.From || "").trim();
  const body = (req.body?.Body || "").trim();
  const optOut = /^\s*(stop|nie|unsubscribe|wypisz|stop nie)\b/i.test(body);
  console.log(`[voice-sms] from=${from} optOut=${optOut} body="${body.slice(0, 80)}"`);

  if (from) {
    appendFile(voiceRepliesPath, JSON.stringify({ ts: new Date().toISOString(), from, body }) + "\n").then(() => mirror(voiceRepliesPath)).catch(() => {});
    if (optOut) { VOICE_SUPPRESSION.add(from); saveVoiceSuppression(); }
    // Notify the owner so replies are actually seen (no inbox on the campaign number).
    const key = process.env.RESEND_API_KEY;
    if (key) {
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: process.env.ALERT_FROM || "Whisp Voice <monitor@whisp.so>",
          to: [OWNER_EMAIL],
          subject: optOut ? `Voice campaign: OPT-OUT from ${from}` : `Voice campaign reply from ${from}`,
          text: `From: ${from}\n${optOut ? "(STOP — added to do-not-call list)\n" : ""}\n${body}`,
        }),
      }).catch(() => {});
    }
  }
  // Empty TwiML: acknowledge without auto-replying (avoids unsolicited outbound SMS).
  res.setHeader("Content-Type", "text/xml");
  res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response></Response>`);
});

// Inbound voice — a prospect calling the campaign number back. Forward to the
// owner's cell if configured; otherwise leave a short Polish voicemail prompt.
app.post("/api/voice/incoming", (req, res) => {
  if (!validateTwilio(req)) { res.status(403).send("Forbidden"); return; }
  const from = (req.body?.From || "").trim();
  console.log(`[voice-incoming] call-back from ${from}`);
  res.setHeader("Content-Type", "text/xml");
  if (VOICE_FORWARD_TO && TWILIO_FROM_NUMBER) {
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Dial callerId="${xmlEscape(TWILIO_FROM_NUMBER)}" timeout="25">${xmlEscape(VOICE_FORWARD_TO)}</Dial>\n</Response>`);
  } else {
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Say language="pl-PL">Dziękujemy za telefon. Proszę zostawić wiadomość po sygnale, oddzwonimy.</Say>\n  <Record maxLength="120" playBeep="true"/>\n</Response>`);
  }
});

// Suppression list for the runner (mirrors GET /api/admin/unsubscribed usage).
app.get("/api/voice/suppression", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  res.json([...VOICE_SUPPRESSION]);
});

// Manually add numbers to the do-not-call list. Body: { numbers: ["+48..."] }
app.post("/api/voice/suppress", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const nums: string[] = Array.isArray(req.body?.numbers) ? req.body.numbers : [];
  nums.forEach(n => { const t = String(n).trim(); if (t) VOICE_SUPPRESSION.add(t); });
  saveVoiceSuppression();
  res.json({ ok: true, total: VOICE_SUPPRESSION.size });
});

// Analytics endpoints
app.get("/api/admin/analytics/overview", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const [templates, funnel] = await Promise.all([getTemplateStats(), getFunnel()]);
  res.json({ templates, funnel });
});

app.get("/api/admin/analytics/breakdown", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const [byCountry, byIndustry] = await Promise.all([getCountryBreakdown(), getIndustryBreakdown()]);
  res.json({ byCountry, byIndustry });
});

app.get("/api/admin/analytics/daily", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const days = parseInt(req.query.days as string) || 7;
  res.json(await getDailyStats(days));
});

// Conversation analytics
app.get("/api/admin/analytics/conversations", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const limit = Math.min(parseInt(req.query.n as string) || 50, 200);
  const summary = await getConversationSummary(limit);
  res.json(summary);
});

app.get("/api/admin/analytics/conversation/:tenantId/:sessionId", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const messages = await getConversation(req.params.tenantId, req.params.sessionId);
  res.json(messages);
});

// Experiment results
app.get("/api/admin/analytics/experiments", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const expId = (req.query.id as string) || "widget-start-state";
  const results = await getExperimentResults(expId);
  res.json({ experiment: expId, results });
});

// Admin tenants list
app.get("/api/admin/tenants", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const tenants = listTenants().map((t: any) => ({
    id: t.id, domain: t.domain, email: t.email, status: t.status, chunksCount: t.chunksCount,
  }));
  res.json(tenants);
});

// Traffic statistics page: ads / page visits, demos, conversations. The page is a static shell; its numbers
// need the admin secret (header), the demo-pass cookie, or the statistics login below.
//
// Statistics login: one shared login + password (STATS_USER / STATS_PASSWORD on Render) that opens ONLY this
// page's numbers - nothing else an admin can do. Signing in sets a 30-day cookie; the cookie value is derived
// from the password, so changing STATS_PASSWORD signs every browser out. Off while either variable is unset.
function statsCreds(): { name: string; password: string } | null {
  const name = (process.env.STATS_USER || "").trim(), password = process.env.STATS_PASSWORD || "";
  return name && password.length >= 12 && ADMIN_SECRET_OK ? { name, password } : null;
}
function statsPassToken(c: { name: string; password: string }): string {
  return createHmac("sha256", ADMIN_SECRET).update(`stats-pass|${c.name}|${c.password}`).digest("base64url").slice(0, 32);
}
function statsPassOk(req: express.Request): boolean {
  const c = statsCreds();
  const m = String(req.headers.cookie || "").match(/(?:^|;\s*)wstats=([A-Za-z0-9_-]+)/);
  return !!c && !!m && safeStrEq(m[1], statsPassToken(c));
}
// 8 wrong tries per IP per 15 minutes (docs/limits.md), then 429 until the window ends.
const statsLoginFails = new Map<string, { count: number; resetAt: number }>();
app.post("/api/admin/stats/login", (req, res) => {
  const c = statsCreds();
  if (!c) return res.status(403).json({ error: "The statistics login is not set up." });
  const ip = clientIp(req), now = Date.now();
  let f = statsLoginFails.get(ip);
  if (f && now > f.resetAt) { statsLoginFails.delete(ip); f = undefined; }
  if (f && f.count >= 8) return res.status(429).json({ error: "Too many tries. Wait 15 minutes and try again." });
  const login = String(req.body?.login || "").trim().toLowerCase(), password = String(req.body?.password || "");
  // Both compared in full (no early exit) so the answer does not tell which of the two was wrong.
  const okName = safeStrEq(login, c.name.toLowerCase()), okPass = safeStrEq(password, c.password);
  if (!okName || !okPass) {
    statsLoginFails.set(ip, { count: (f?.count || 0) + 1, resetAt: f?.resetAt || now + 15 * 60000 });
    if (statsLoginFails.size > 5000) for (const [k, v] of statsLoginFails) if (now > v.resetAt) statsLoginFails.delete(k);
    logAbuse("stats_login_failed", `ip:${ip}`);
    return res.status(403).json({ error: "Wrong login or password." });
  }
  statsLoginFails.delete(ip);
  res.setHeader("Set-Cookie", `wstats=${statsPassToken(c)}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax`);
  res.set("Cache-Control", "no-store").json({ ok: true });
});
app.post("/api/admin/stats/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "wstats=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  res.json({ ok: true });
});
app.get("/admin/stats", (_, res) => {
  res.set("X-Robots-Tag", "noindex").sendFile(resolve(__dirname, "../public/admin-stats.html"));
});
app.get("/api/admin/stats", async (req, res) => {
  if (!adminOk(req) && !demoPassOk(req) && !statsPassOk(req)) return res.status(403).json({ error: "Forbidden" });
  const days = Math.min(Math.max(parseInt(req.query.days as string) || 30, 1), 90);
  try {
    const tenants = listTenants().map((t: any) => ({ id: t.id, domain: t.domain, email: t.email, status: t.status, chunksCount: t.chunksCount, createdAt: t.createdAt }));
    const stats = await siteStats(days, req.query.internal === "1", tenants);
    const ads = await (await import("../src/analytics/meta-ads.js")).metaAds(stats.from, stats.to);
    res.set("Cache-Control", "no-store").json({ ...stats, ads });
  } catch (e: any) {
    res.status(502).json({ error: `Statistics not available: ${String(e?.message || e).slice(0, 160)}` });
  }
});

// Admin demo visits
app.get("/api/admin/demo-visits", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const n = Math.min(parseInt(req.query.n as string) || 50, DEMO_VISITS_MAX);
  const tenant = req.query.tenant as string | undefined;
  let visits = DEMO_VISITS;
  if (tenant) visits = visits.filter(v => v.tenantId === tenant);
  const unique = new Set(visits.map(v => v.tenantId));
  res.json({ total: visits.length, uniqueTenants: unique.size, visits: visits.slice(-n) });
});

// Admin logs endpoint
app.get("/api/admin/logs", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  const level = req.query.level as string | undefined;
  const n = Math.min(parseInt(req.query.n as string) || 100, LOG_MAX);
  const search = (req.query.q as string || "").toLowerCase();
  let logs = LOG_RING;
  if (level) logs = logs.filter(l => l.level === level);
  if (search) logs = logs.filter(l => l.msg.toLowerCase().includes(search));
  res.json(logs.slice(-n));
});

// Email unsubscribe (one-click POST + GET confirmation page)
const UNSUBSCRIBED = new Set<string>();
const unsubPath = resolve(__dirname, "../data/unsubscribed.json");
try { const saved = JSON.parse(require("fs").readFileSync(unsubPath, "utf-8")); saved.forEach((e: string) => UNSUBSCRIBED.add(e)); } catch {}

app.post("/unsubscribe", async (req, res) => {
  const email = (req.query.email as string || req.body?.email || "").toLowerCase().trim();
  if (email) {
    UNSUBSCRIBED.add(email);
    await writeFile(unsubPath, JSON.stringify([...UNSUBSCRIBED], null, 2)); void mirror(unsubPath);
    console.log(`[unsubscribe] ${email}`);
    recordEvent(email, "unsubscribe").catch(() => {});
  }
  res.status(200).send("OK");
});

app.get("/unsubscribe", async (req, res) => {
  const email = (req.query.email as string || "").toLowerCase().trim();
  const confirmed = req.query.confirmed === "1";
  if (email && confirmed) {
    UNSUBSCRIBED.add(email);
    await writeFile(unsubPath, JSON.stringify([...UNSUBSCRIBED], null, 2)); void mirror(unsubPath);
    console.log(`[unsubscribe] ${email}`);
    res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title></head><body style="font-family:system-ui;background:#0a0e1a;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="text-align:center;max-width:400px;padding:40px;"><h2 style="margin:0 0 12px;">You've been unsubscribed</h2><p style="color:#94a3b8;font-size:15px;">You won't receive any more emails from Whisp. Sorry for the bother.</p></div></body></html>`);
  } else {
    res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe</title></head><body style="font-family:system-ui;background:#0a0e1a;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="text-align:center;max-width:400px;padding:40px;"><h2 style="margin:0 0 12px;">Unsubscribe from Whisp</h2><p style="color:#94a3b8;font-size:15px;margin-bottom:24px;">Click the button below to stop receiving emails from us.</p><a href="/unsubscribe?email=${encodeURIComponent(email)}&confirmed=1" style="display:inline-block;background:#3b82f6;color:#fff;font-size:14px;font-weight:600;padding:12px 24px;border-radius:10px;text-decoration:none;">Unsubscribe</a></div></body></html>`);
  }
});

app.delete("/api/admin/unsubscribed", async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  UNSUBSCRIBED.clear();
  await writeFile(unsubPath, JSON.stringify([], null, 2)); void mirror(unsubPath);
  res.json({ ok: true, cleared: true });
});

app.get("/api/admin/unsubscribed", (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: "Forbidden" });
  res.json([...UNSUBSCRIBED]);
});

// Booking redirect - keeps all email links on whisp.so domain
app.get("/book", (_, res) => {
  res.redirect("https://cal.com/whisp/15min");
});

// Static assets
app.use(express.static(resolve(__dirname, "../public")));

// (CF token load + D1 registry hydration happen early, right after DB init above —
// the token can still be rotated by an R2 file write without a redeploy.)

// Background re-verification sweep: hasVectors() runs only once at scrape time, so
// a tenant that loses its vectors afterward (drain, corruption, over-delete) would
// otherwise stay 'active' forever. Each cycle probes a rotating slice of active+broken
// tenants and reconciles status with reality — demote confirmed-empty 'active' to
// 'broken', re-promote a 'broken' that has vectors again (self-correcting against a
// transient false negative). Conservative: small slice, rate-limited, retry-before-
// demote, and NEVER demote on a probe error.
let sweepCursor = 0;
async function sweepTenants() {
  try {
    const pool = listTenants().filter((t) => t.status === "active" || t.status === "broken");
    if (pool.length === 0) return;
    const SLICE = 40;
    const slice = pool.slice(sweepCursor, sweepCursor + SLICE);
    sweepCursor = (sweepCursor + SLICE) % pool.length;
    for (const t of slice) {
      const probe = async () => {
        try { return await new CloudflareVectorizeStore({ tenantId: t.id }).hasVectors(); }
        catch { return null; } // null = probe error -> never act on it
      };
      let ok = await probe();
      if (ok === false) { await new Promise((r) => setTimeout(r, 3000)); ok = await probe(); } // retry once (eventual consistency)
      if (ok === false && t.status === "active") {
        updateTenant(t.id, { status: "broken" });
        console.warn(`[sweep] ${t.id}: active -> broken (0 queryable vectors)`);
      } else if (ok === true && t.status === "broken") {
        updateTenant(t.id, { status: "active" });
        console.log(`[sweep] ${t.id}: broken -> active (vectors back)`);
      }
      await new Promise((r) => setTimeout(r, 200)); // rate-limit CF queries
    }
  } catch (e: any) {
    console.error(`[sweep] error: ${e?.message || e}`);
  }
}
setInterval(sweepTenants, 10 * 60 * 1000); // 40 tenants / 10 min, cycles all in a few hours

// Start server
const server = app.listen(port, "0.0.0.0", () => {
  console.log(`[multi-tenant] Server ready on port ${port}`);
  console.log(`  Dashboard: http://localhost:${port}/dashboard`);
  console.log(`  API: http://localhost:${port}/api`);
});
// Live voice bot (Twilio ConversationRelay) shares this HTTP server for its WebSocket.
attachVoiceRelayWS(server, tenantManager);
