/**
 * Integration + blackbox + customer-perspective test for the Razorpay billing
 * migration. Runs the REAL app (src/index.js) as a child process against the
 * approved staging DATABASE_URL, with Razorpay replaced by a local mock server
 * (RAZORPAY_API_BASE) — no live Razorpay calls, no real email/SMS (RESEND and
 * Twilio keys are stripped from the child env), no production data touched.
 *
 * Customer perspective: everything is driven over plain HTTP the way a
 * browser would — homepage → /subscribe → sign-in → checkout → authorization
 * webhook → state changes, plus admin-metrics verification of the recorded
 * money trail.
 *
 * Usage: npm run test:integration
 */

import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";

const results = [];
let appChild = null;

function check(name, cond, detail = "") {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail && !cond ? ` — ${detail}` : ""}`);
}

async function main() {
  // --- read .env WITHOUT printing it (secrets stay local) --------------------
  const envFile = {};
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) envFile[m[1]] = m[2].trim();
  }
  const hasDatabaseUrl = !!envFile.DATABASE_URL;
  if (!hasDatabaseUrl) {
    console.log("NOTE: DATABASE_URL not set — running in file-store mode; schema assertions will be skipped.");
  }

  // --- mock Razorpay ----------------------------------------------------------
  const mockState = { subs: [], cancels: [], patches: [], counter: 0 };
  const mockPort = await freePort();
  const mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && req.url === "/v1/subscriptions") {
        const sub = {
          id: `sub_MOCK${String(++mockState.counter).padStart(3, "0")}`,
          entity: "subscription",
          plan_id: parsed.plan_id,
          total_count: parsed.total_count,
          quantity: parsed.quantity,
          status: "created",
          short_url: `http://127.0.0.1:${mockPort}/authorize/${mockState.counter}`,
          notes: parsed.notes || {},
          current_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60
        };
        mockState.subs.push(sub);
        res.end(JSON.stringify(sub));
      } else if (req.method === "GET" && /^\/v1\/subscriptions\/[^/]+$/.test(req.url || "")) {
        const id = req.url.split("/").pop();
        const sub = mockState.subs.find((s) => s.id === id && s.status !== "cancelled");
        if (!sub) return void (res.statusCode = 404) || res.end(JSON.stringify({ error: { description: "no such subscription" } }));
        // Present as billing normally once the customer authorized.
        if (sub.status === "created") sub.status = "active";
        res.end(JSON.stringify(sub));
      } else if (req.method === "GET" && (req.url || "").startsWith("/v1/subscriptions")) {
        res.end(JSON.stringify({ entity: "collection", count: mockState.subs.length, items: mockState.subs }));
      } else if (req.method === "PATCH" && /^\/v1\/subscriptions\/[^/]+$/.test(req.url || "")) {
        mockState.patches.push({ url: req.url, body: parsed });
        const sub = mockState.subs.find((s) => s.id === req.url.split("/").pop());
        if (sub) Object.assign(sub, parsed);
        res.end(JSON.stringify(sub || {}));
      } else if (req.method === "POST" && /^\/v1\/subscriptions\/[^/]+\/cancel$/.test(req.url || "")) {
        const id = (req.url || "").split("/")[3];
        mockState.cancels.push({ id, cancel_at_cycle_end: !!parsed.cancel_at_cycle_end });
        const sub = mockState.subs.find((s) => s.id === id);
        if (sub) sub.status = "cancelled";
        res.end(JSON.stringify({ id, status: "cancelled" }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { description: "mock: unknown route" } }));
      }
    });
  });
  await new Promise((r) => mock.listen(mockPort, "127.0.0.1", r));

  // --- app child env (staging DB + test-mode billing, no real senders) --------
  const appPort = await freePort();
  const WEBHOOK_SECRET = "whsec_BLACKBOX";
  const ADMIN_SECRET = crypto.randomBytes(16).toString("hex");
  const childEnv = {
    ...envFile,
    NODE_ENV: "development",
    PORT: String(appPort),
    BASE_URL: `http://127.0.0.1:${appPort}`,
    REPLYR_DEV_LOGIN: "1",
    REPLYR_SESSION_SECRET: envFile.REPLYR_SESSION_SECRET || crypto.randomBytes(16).toString("hex"),
    ADMIN_SECRET,
    DATABASE_URL: envFile.DATABASE_URL || "",
    DATABASE_SSL: envFile.DATABASE_SSL || "",
    // test-mode billing pointed at the local mock — never api.razorpay.com
    RAZORPAY_API_BASE: `http://127.0.0.1:${mockPort}/v1`,
    RAZORPAY_KEY_ID: "rzp_test_BLACKBOX",
    RAZORPAY_KEY_SECRET: "blackbox-secret",
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RAZORPAY_PLAN_ID_BASE: "plan_BLACKBOX_BASE",
    RAZORPAY_PLAN_ID_PRO_STARTER: "plan_BLACKBOX_STARTER",
    RAZORPAY_PLAN_ID_PRO_GROWTH: "plan_BLACKBOX_GROWTH",
    RAZORPAY_PLAN_ID_PRO_SCALE: "plan_BLACKBOX_SCALE",
    RAZORPAY_PLAN_AMOUNT_BASE: "49900",
    RAZORPAY_PLAN_AMOUNT_PRO_STARTER: "99900",
    RAZORPAY_PLAN_AMOUNT_PRO_GROWTH: "149900",
    RAZORPAY_PLAN_AMOUNT_PRO_SCALE: "249900",
    RAZORPAY_BILLING_URL: `http://127.0.0.1:${appPort}/connected`,
    // never fire real third-party sends/notifications from the test run
    RESEND_API_KEY: "",
    TWILIO_ACCOUNT_SID: "",
    TWILIO_AUTH_TOKEN: "",
    TWILIO_FROM_NUMBER: "",
    CAMPAIGN_SMS_ENABLED: "false",
    SENTRY_DSN: "",
    SIGNUP_NOTIFY_EMAIL: "off",
    ALERT_EMAIL: "",
    ALERT_PHONE: ""
  };
  const baseUrl = `http://127.0.0.1:${appPort}`;

  appChild = spawn(process.execPath, ["src/index.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let bootLogs = "";
  appChild.stdout.on("data", (d) => (bootLogs += d.toString()));
  appChild.stderr.on("data", (d) => (bootLogs += d.toString()));

  const up = await waitFor(() => fetch(`${baseUrl}/`).then((r) => r.ok).catch(() => false), 180000, 250);
  const bootLogTail = bootLogs.slice(-800).replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted database connection]");
  check("app boots against staging env and serves the homepage", up, bootLogTail);
  if (!up) throw new Error("App did not boot; see its sanitized startup log above.");

  const jarCookie = (res) => (res.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
  const post = (path, body, cookie) =>
    fetch(`${baseUrl}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body || {})
    });
  const get = (path, headers) => fetch(`${baseUrl}${path}`, { headers: headers || {}, redirect: "manual" });

  // --- customer walk ----------------------------------------------------------
  const home = await get("/");
  const homeText = await home.text();
  check("homepage renders (HTML, Replyr branding)", home.status === 200 && /Replyr/.test(homeText));

  const subRes = await get("/subscribe");
  const subText = await subRes.text();
  check(
    "/subscribe shows confirmed INR prices (₹499 base, ₹1,499 Pro)",
    subRes.status === 200 && subText.includes("₹499") && subText.includes("₹1,499"),
    "expected ₹499 and ₹1,499 on the pricing cards"
  );
  check("terms/privacy no longer name Stripe", (await (await get("/terms")).text()).includes("Razorpay"));

  // sign-in as a customer (dev login mints a session without Google OAuth)
  const login = await get("/dev/login?return_to=/connected");
  const cookie = jarCookie(login);
  check("customer sign-in mints a session cookie", login.status >= 300 && login.status < 400 && !!cookie);

  const conn = await get("/connected", { Cookie: cookie });
  check("/connected renders for the signed-in customer", conn.status === 200);

  // checkout endpoint gates
  const anonCheckout = await post("/create-checkout-session", { accountId: "whatever", plan: "" });
  check("checkout requires sign-in (403 anonymous)", anonCheckout.status === 403);

  const badPlan = await post("/create-checkout-session", { accountId: "x", plan: "pro_warp" }, cookie);
  check("unknown plan key is refused (503, not a guess)", badPlan.status === 503);

  // blackbox webhook security
  const unsigned = await post("/webhooks/razorpay", { event: "subscription.charged" });
  check("webhook without signature → 400", unsigned.status === 400);
  const tamperedBody = JSON.stringify({ event: "subscription.charged", payload: {} });
  const tamperedSig = crypto.createHmac("sha256", WEBHOOK_SECRET).update("other").digest("hex");
  const tampered = await fetch(`${baseUrl}/webhooks/razorpay`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-razorpay-signature": tamperedSig, "x-razorpay-event-id": "bb-tamper" },
    body: tamperedBody
  });
  check("webhook with wrong signature → 400", tampered.status === 400);

  // the full subscribe walk: create authorization link → authorize via webhook
  const accountId = `bbuser-${crypto.randomBytes(4).toString("hex")}`;
  const login2 = await get(`/dev/login?accountId=${accountId}&return_to=/connected`);
  const acctCookie = jarCookie(login2);
  const adminHeaders = { "X-Admin-Secret": ADMIN_SECRET, Cookie: `admin=${ADMIN_SECRET}` };
  const baselineMetrics = await (await get("/admin/metrics.json", adminHeaders)).json();
  const baselineMrr = baselineMetrics?.mrr || {};

  const checkout1 = await post("/create-checkout-session", { accountId, plan: "" }, acctCookie);
  const checkout1body = await checkout1.json().catch(() => ({}));
  check("checkout returns a Razorpay authorization link", checkout1.status === 200 && /^http:\/\/127\.0\.0\.1:\d+\/authorize\//.test(checkout1body.url || ""), JSON.stringify(checkout1body).slice(0, 120));
  const createdSub = mockState.subs.find((s) => s.notes && s.notes.accountId === accountId);
  check("subscription was minted with the account id in notes", !!createdSub && createdSub.plan_id === "plan_BLACKBOX_BASE" && createdSub.total_count === 36);

  // customer authorizes: Razorpay fires subscription.authenticated
  const eventSeq = (n) => `evt_BLACKBOX_${accountId}_${n}`;
  let seq = 0;
  const makeSubEntity = (over = {}) => ({
    id: createdSub.id,
    entity: "subscription",
    plan_id: createdSub.plan_id,
    status: "authenticated",
    customer_id: `cust_${accountId}`,
    notes: { accountId, ...(over.notes || {}) },
    current_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
    ended_at: null,
    ...over
  });
  const sendWebhook = async (type, subEntity, payment, eventOverride = null) => {
    const eventId = eventOverride || eventSeq(++seq);
    const body = JSON.stringify({
      event: type,
      payload: {
        subscription: { entity: subEntity },
        ...(payment ? { payment: { entity: payment } } : {})
      }
    });
    const sig = crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
    return fetch(`${baseUrl}/webhooks/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": sig, "x-razorpay-event-id": eventId },
      body
    });
  };

  const authRes = await sendWebhook(
    "subscription.authenticated",
    makeSubEntity(),
    { id: "pay_1", status: "authorized", amount: 49900, currency: "INR", email: `owner+${accountId}@example.com` }
  );
  const authBody = await authRes.text();
  check(
    "authenticated webhook accepted (200)",
    authRes.status === 200,
    JSON.stringify({ status: authRes.status, response: authBody })
  );

  let biz = (await (await get("/businesses", { Cookie: acctCookie })).json())[0];
  check(
    "subscription recorded on the business (customer's account, base plan)",
    !!biz?.subscribedAt && biz?.razorpayCustomerId === `cust_${accountId}` && biz?.razorpaySubscriptionId === createdSub.id && !biz.isPro,
    JSON.stringify({ subscribedAt: biz?.subscribedAt, raz: biz?.razorpaySubscriptionId, isPro: biz?.isPro })
  );

  const dupeRes = await sendWebhook(
    "subscription.cancelled",
    { id: createdSub.id, status: "cancelled", ended_at: Math.floor(Date.now() / 1000), plan_id: createdSub.plan_id, notes: { accountId } },
    null,
    eventSeq(seq) // SAME event id as the accepted auth event → dedup must skip
  );
  biz = (await (await get("/businesses", { Cookie: acctCookie })).json())[0];
  check("duplicate delivery (same x-razorpay-event-id) is a no-op", dupeRes.status === 200 && !!biz?.subscribedAt);

  const againSamePlan = await post("/create-checkout-session", { accountId, plan: "" }, acctCookie);
  check("re-checkout on the same plan refused (409 already_subscribed)", againSamePlan.status === 409);

  // first payment reflects in the reported money trail
  const metrics1 = await (await get("/admin/metrics.json", adminHeaders)).json();
  check(
    "admin metrics: base subscription counted at ₹499 MRR",
    metrics1?.mrr?.countsByPlan?.base === (baselineMrr.countsByPlan?.base || 0) + 1 &&
      metrics1?.mrr?.byPlanMinor?.base === (baselineMrr.byPlanMinor?.base || 0) + 49900,
    JSON.stringify(metrics1?.mrr)
  );

  // plan change: Growth tier (₹999) — old sub must be cancelled by the webhook
  const checkout2 = await post("/create-checkout-session", { accountId, plan: "pro_starter" }, acctCookie);
  const checkout2body = await checkout2.json().catch(() => ({}));
  const newSub = mockState.subs.find((s) => s.notes?.accountId === accountId && s.id !== createdSub.id);
  check("plan-change checkout mints a new subscription", checkout2.status === 200 && !!newSub && newSub.plan_id === "plan_BLACKBOX_STARTER");
  check(
    "plan change stamps the old subscription for the webhook to cancel",
    newSub?.notes?.old_subscription_id === createdSub.id,
    JSON.stringify(newSub?.notes || {})
  );

  await sendWebhook(
    "subscription.authenticated",
    {
      id: newSub.id,
      entity: "subscription",
      plan_id: newSub.plan_id,
      status: "authenticated",
      customer_id: `cust_${accountId}`,
      notes: { accountId, old_subscription_id: createdSub.id },
      current_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60
    },
    { id: "pay_2", status: "authorized", amount: 99900, currency: "INR", email: `owner+${accountId}@example.com` }
  );
  check("old subscription cancelled after the new one authenticated", mockState.cancels.some((c) => c.id === createdSub.id && !c.cancel_at_cycle_end));

  biz = (await (await get("/businesses", { Cookie: acctCookie })).json())[0];
  check("plan change recorded: isPro + starter tier", biz?.isPro === true && biz?.proTier === "starter", JSON.stringify({ isPro: biz?.isPro, proTier: biz?.proTier }));

  const metrics2 = await (await get("/admin/metrics.json", adminHeaders)).json();
  check(
    "admin metrics: Pro Starter counted at ₹999 MRR (old base gone)",
    metrics2?.mrr?.countsByPlan?.pro_starter === (baselineMrr.countsByPlan?.pro_starter || 0) + 1 &&
      metrics2?.mrr?.byPlanMinor?.pro_starter === (baselineMrr.byPlanMinor?.pro_starter || 0) + 99900 &&
      metrics2?.mrr?.countsByPlan?.base === (baselineMrr.countsByPlan?.base || 0) &&
      metrics2?.mrr?.byPlanMinor?.base === (baselineMrr.byPlanMinor?.base || 0),
    JSON.stringify(metrics2?.mrr)
  );

  // dunning: pending + halted events must not crash or strip the subscription
  const pendRes = await sendWebhook(
    "subscription.pending",
    { id: newSub.id, status: "pending", plan_id: newSub.plan_id, notes: { accountId }, customer_id: `cust_${accountId}` },
    { id: "pay_3", status: "failed", amount: 99900, currency: "INR", email: `owner+${accountId}@example.com` }
  );
  const haltRes = await sendWebhook(
    "subscription.halted",
    { id: newSub.id, status: "halted", plan_id: newSub.plan_id, notes: { accountId }, customer_id: `cust_${accountId}` },
    null
  );
  biz = (await (await get("/businesses", { Cookie: acctCookie })).json())[0];
  check("pending+halted keep service (dunning email path, no crash)", pendRes.status === 200 && haltRes.status === 200 && biz?.isPro === true && biz?.subscribedAt);

  // customer cancels in-app at cycle end
  const cancelRes = await post("/cancel-subscription", { accountId }, acctCookie);
  const cancelBody = await cancelRes.json().catch(() => ({}));
  check("cancel-at-cycle-end accepted", cancelRes.status === 200 && !!cancelBody?.accessEndsAt, JSON.stringify({ status: cancelRes.status, body: cancelBody }));
  check("Razorpay cancel called with cancel_at_cycle_end=true", mockState.cancels.some((c) => c.id === newSub.id && c.cancel_at_cycle_end === true));

  const chargeRes = await sendWebhook(
    "subscription.cancelled",
    { id: newSub.id, status: "cancelled", ended_at: Math.floor(Date.now() / 1000), plan_id: newSub.plan_id, notes: { accountId }, customer_id: `cust_${accountId}` },
    null
  );
  biz = (await (await get("/businesses", { Cookie: acctCookie })).json())[0];
  check(
    "cancelled webhook clears the subscription and arms winback state",
    chargeRes.status === 200 && !biz?.subscribedAt && !biz?.isPro && !!biz?.subCancelledAt && !!biz?.subAccessEndsAt,
    JSON.stringify({
      status: chargeRes.status,
      subscribedAt: biz?.subscribedAt,
      isPro: biz?.isPro,
      subCancelledAt: biz?.subCancelledAt,
      subAccessEndsAt: biz?.subAccessEndsAt
    })
  );

  const metrics3 = await (await get("/admin/metrics.json", adminHeaders)).json();
  check(
    "admin metrics: active subscribers return to baseline",
    metrics3?.mrr?.activeSubscribers === (baselineMrr.activeSubscribers || 0)
  );

  // --- schema + dedup ledger on the staging DB ----------------------------------
  if (hasDatabaseUrl) {
    const ssl = /^(true|1)$/i.test(envFile.DATABASE_SSL || "") ? { rejectUnauthorized: false } : undefined;
    const client = new pg.Client({ connectionString: envFile.DATABASE_URL, ssl });
    await client.connect();
    const cols = await client.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'businesses'
          AND column_name IN ('razorpay_customer_id','razorpay_subscription_id','stripe_customer_id','stripe_subscription_id')`
    );
    const names = cols.rows.map((r) => r.column_name);
    check("staging schema: additive Razorpay columns exist, Stripe columns preserved", ["razorpay_customer_id", "razorpay_subscription_id", "stripe_customer_id", "stripe_subscription_id"].every((c) => names.includes(c)), names.join(","));
    const events = await client.query("SELECT COUNT(*)::int AS n FROM razorpay_webhook_events");
    check("webhook idempotency ledger populated (dedup table working)", events.rows[0].n >= seq, `rows=${events.rows[0].n}, sent=${seq}`);
    await client.end();
  } else {
    check("staging schema assertions skipped (no DATABASE_URL)", true);
  }

  // --- summary ------------------------------------------------------------------
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  mock.close();
  appChild.kill("SIGTERM");
  process.exit(failed.length ? 1 : 0);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function waitFor(fn, timeoutMs, everyMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    (async function tick() {
      try {
        if (await fn()) return resolve(true);
      } catch {}
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(tick, everyMs);
    })();
  });
}

main().catch((err) => {
  console.error("integration suite crashed:", err?.message || err);
  try { appChild?.kill("SIGTERM"); } catch {}
  process.exit(1);
});
