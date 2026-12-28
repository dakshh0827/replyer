/**
 * Razorpay billing unit tests — the billing correctness paths that used to
 * live in stripePricing.test.js + billingGuard.test.js, plus the pieces
 * unique to Razorpay: webhook signature verification, event normalization,
 * plan mapping, and webhoook idempotency decision.
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  getRazorpayPlanIds,
  planFromRequest,
  planTierFromPlanId,
  verifyRazorpayWebhookSignature,
  normalizeRazorpayEvent,
  classifyCheckoutAttempt,
  cancelSubscriptionQuietly,
  razorpayClient
} from "../src/razorpay.js";

const ENV = {
  RAZORPAY_PLAN_ID_BASE: "plan_base_00000001",
  RAZORPAY_PLAN_ID_PRO_STARTER: "plan_starter00001",
  RAZORPAY_PLAN_ID_PRO_GROWTH: "plan_growth00001",
  RAZORPAY_PLAN_ID_PRO_SCALE: "plan_scale00001"
};

const planIds = getRazorpayPlanIds(ENV);

// --- plan mapping -------------------------------------------------------------

test("planFromRequest: maps every plan key to the configured Razorpay plan", () => {
  assert.deepEqual(planFromRequest("", planIds), { planId: planIds.base, isPro: false, tier: "starter" });
  assert.deepEqual(planFromRequest("base", planIds), { planId: planIds.base, isPro: false, tier: "starter" });
  assert.deepEqual(planFromRequest("pro", planIds), { planId: planIds.starter, isPro: true, tier: "starter" });
  assert.deepEqual(planFromRequest("pro_starter", planIds), { planId: planIds.starter, isPro: true, tier: "starter" });
  assert.deepEqual(planFromRequest("pro_growth", planIds), { planId: planIds.growth, isPro: true, tier: "growth" });
  assert.deepEqual(planFromRequest("pro_scale", planIds), { planId: planIds.scale, isPro: true, tier: "scale" });
});

test("planFromRequest: unset plan env var → null (never a wrong subscription)", () => {
  const partial = { RAZORPAY_PLAN_ID_BASE: "plan_base_00000001", RAZORPAY_PLAN_ID_PRO_STARTER: "plan_starter00001" };
  const ids = getRazorpayPlanIds(partial);
  assert.equal(planFromRequest("pro_scale", ids), null);
  assert.equal(planFromRequest("pro_warp", ids), null);
  assert.equal(planFromRequest("", ids).planId, partial.RAZORPAY_PLAN_ID_BASE);
  assert.equal(planFromRequest("", getRazorpayPlanIds({})), null);
});

test("planTierFromPlanId: subscription plan id → { isPro, proTier } (unknown → base)", () => {
  assert.deepEqual(planTierFromPlanId(planIds.scale, planIds), { isPro: true, proTier: "scale" });
  assert.deepEqual(planTierFromPlanId(planIds.growth, planIds), { isPro: true, proTier: "growth" });
  assert.deepEqual(planTierFromPlanId(planIds.starter, planIds), { isPro: true, proTier: "starter" });
  assert.deepEqual(planTierFromPlanId(planIds.base, planIds), { isPro: false, proTier: "starter" });
  assert.deepEqual(planTierFromPlanId("plan_nope", planIds), { isPro: false, proTier: "starter" });
  assert.deepEqual(planTierFromPlanId(null, planIds), { isPro: false, proTier: "starter" });
});

// --- webhook signature verification -------------------------------------------

const SECRET = "whsec_test_123";
const bodyText = JSON.stringify({ event: "subscription.charged", payload: { subscription: { entity: { id: "sub_1" } } } });

function sign(text, secret = SECRET) {
  return crypto.createHmac("sha256", secret).update(text).digest("hex");
}

test("verifyRazorpayWebhookSignature: valid HMAC over raw body passes", () => {
  assert.equal(verifyRazorpayWebhookSignature(bodyText, sign(bodyText), SECRET), true);
  assert.equal(verifyRazorpayWebhookSignature(Buffer.from(bodyText), sign(bodyText), SECRET), true);
});

test("verifyRazorpayWebhookSignature: tampered body / wrong secret / missing pieces fail", () => {
  assert.equal(verifyRazorpayWebhookSignature(bodyText + " ", sign(bodyText), SECRET), false);
  assert.equal(verifyRazorpayWebhookSignature(bodyText, sign("other-body"), SECRET), false);
  assert.equal(verifyRazorpayWebhookSignature(bodyText, sign(bodyText, "whsec_OTHER"), SECRET), false);
  assert.equal(verifyRazorpayWebhookSignature(bodyText, "", SECRET), false);
  assert.equal(verifyRazorpayWebhookSignature(bodyText, sign(bodyText), ""), false);
  assert.equal(verifyRazorpayWebhookSignature(null, sign(bodyText), SECRET), false);
});

// --- event normalization --------------------------------------------------------

test("normalizeRazorpayEvent: subscription + payment entities, notes, statuses", () => {
  const norm = normalizeRazorpayEvent({
    event: "subscription.authenticated",
    payload: {
      subscription: {
        entity: {
          id: "sub_00001",
          plan_id: "plan_starter00001",
          status: "authenticated",
          customer_id: "cust_00001",
          notes: { accountId: "acct-1" },
          current_end: 1893456000,
          ended_at: null
        }
      },
      payment: {
        entity: { id: "pay_00001", status: "authorized", amount: 390000, currency: "INR", email: "a@b.com" }
      }
    }
  });
  assert.equal(norm.type, "subscription.authenticated");
  assert.equal(norm.subscription.id, "sub_00001");
  assert.equal(norm.subscription.planId, "plan_starter00001");
  assert.equal(norm.subscription.customerId, "cust_00001");
  assert.equal(norm.subscription.notes.accountId, "acct-1");
  assert.equal(norm.payment.amount, 390000);
  assert.equal(norm.payment.currency, "INR");
  assert.equal(norm.payment.email, "a@b.com");
});

test("normalizeRazorpayEvent: cancelled webhook carries endedAt; malformed input → null", () => {
  const norm = normalizeRazorpayEvent({
    event: "subscription.cancelled",
    payload: { subscription: { entity: { id: "sub_2", status: "cancelled", ended_at: 1893456000, notes: { old_subscription_id: "sub_1" } } } }
  });
  assert.equal(norm.type, "subscription.cancelled");
  assert.equal(norm.subscription.endedAt, 1893456000);
  assert.equal(norm.subscription.oldSubscriptionId, "sub_1");
  assert.equal(normalizeRazorpayEvent(null), null);
  assert.equal(normalizeRazorpayEvent({}), null);
  assert.equal(normalizeRazorpayEvent({ event: "payment.authorized" }).subscription, null);
});

// --- duplicate / plan-change guard ----------------------------------------------

test("classifyCheckoutAttempt: first / duplicate / plan_change", () => {
  // Guardable = authenticated|active only; anything else (or absent) is "first".
  assert.deepEqual(classifyCheckoutAttempt({ existing: null, requestedPlanId: "plan_B" }), { kind: "first" });
  assert.deepEqual(classifyCheckoutAttempt({ existing: { id: "sub_x", status: "pending", plan_id: "plan_B" }, requestedPlanId: "plan_B" }), { kind: "first" });
  assert.deepEqual(classifyCheckoutAttempt({ existing: { id: "sub_x", status: "active", plan_id: "plan_B" }, requestedPlanId: "plan_B" }), { kind: "duplicate" });
  assert.deepEqual(classifyCheckoutAttempt({ existing: { id: "sub_x", status: "authenticated", plan_id: "plan_A" }, requestedPlanId: "plan_B" }), {
    kind: "plan_change",
    oldSubscriptionId: "sub_x"
  });
});

test("cancelSubscriptionQuietly: swallows failures, returns true only on confirmed cancel", async () => {
  const ok = { cancelSubscription: async () => ({ id: "sub_1", status: "cancelled" }) };
  const broken = {
    cancelSubscription: async () => {
      throw new Error("razorpay 400");
    }
  };
  const warns = [];
  assert.equal(await cancelSubscriptionQuietly(ok, "sub_1", { logger: { warn: (...a) => warns.push(a) } }), true);
  assert.equal(await cancelSubscriptionQuietly(broken, "sub_1", { logger: { warn: (...a) => warns.push(a) } }), false);
  assert.equal(await cancelSubscriptionQuietly(null, "sub_1"), false);
  assert.equal(warns.length, 1);
});

// --- client ---------------------------------------------------------------------

test("razorpayClient: null without keys; with keys uses keyId basic auth", async () => {
  assert.equal(razorpayClient({}), null);
  assert.equal(razorpayClient({ RAZORPAY_KEY_ID: "id" }), null);
  const client = razorpayClient({ RAZORPAY_KEY_ID: "rzp_test_id", RAZORPAY_KEY_SECRET: "secret" });
  assert.ok(client);
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, json: async () => ({ id: "sub_1" }) };
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await client.createSubscription({ plan_id: "plan_1", total_count: 36, notes: { accountId: "a" } });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.razorpay\.com\/v1\/subscriptions$/);
    assert.match(calls[0].opts.headers.Authorization, /^Basic /);
    assert.equal(calls[0].opts.method, "POST");
    const parsed = JSON.parse(calls[0].opts.body);
    assert.equal(parsed.plan_id, "plan_1");
    assert.equal(parsed.notes.accountId, "a");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("razorpayClient: non-2xx response → RazorpayApiError with description", async () => {
  const client = razorpayClient({ RAZORPAY_KEY_ID: "rzp_test_id", RAZORPAY_KEY_SECRET: "secret" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: { code: "BAD_REQUEST", description: "nope" } }) });
  try {
    await assert.rejects(() => client.getSubscription("sub_9"), /nope/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
