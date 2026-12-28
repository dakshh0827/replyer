/**
 * Razorpay billing: thin API client + pure mapping/idempotency helpers.
 *
 * No SDK dependency — native fetch + Basic auth + node:crypto. Everything
 * pure is exported for tests; the IO client is injectable everywhere it is
 * used. replaces the former Stripe integration (stripePricing.js,
 * billingGuard.js — deleted).
 *
 * Plans live in the Razorpay dashboard; the app maps its own plan keys
 * (base, pro_starter, pro_growth, pro_scale) to RAZORPAY_PLAN_ID_* env vars,
 * exactly the way the Stripe flow mapped plan keys to price IDs.
 */

import crypto from "node:crypto";

export const DEFAULT_RAZORPAY_API_BASE = "https://api.razorpay.com/v1";

// Statuses where the subscription exists and grants service. pending/halted
// keep access (Stripe's past_due behaved the same — service stops on
// cancellation, not on a failed charge), but they are NOT "normally billing",
// so the duplicate guard lets the customer re-subscribe onto a fresh mandate.
export const LIVE_STATUSES = new Set(["authenticated", "active", "pending", "halted"]);
export const BILLING_STATUSES = new Set(["authenticated", "active"]);

/** @returns {{ base: string, starter: string, growth: string, scale: string, pro: string[], all: string[] }} */
export function getRazorpayPlanIds(env = process.env) {
  const base = (env.RAZORPAY_PLAN_ID_BASE || "").trim();
  const starter = (env.RAZORPAY_PLAN_ID_PRO_STARTER || "").trim();
  const growth = (env.RAZORPAY_PLAN_ID_PRO_GROWTH || "").trim();
  const scale = (env.RAZORPAY_PLAN_ID_PRO_SCALE || "").trim();
  const pro = [starter, growth, scale].filter(Boolean);
  return { base, starter, growth, scale, pro, all: [base, ...pro].filter(Boolean) };
}

/**
 * Map a checkout request's plan key to a Razorpay plan.
 * @returns {{ planId: string, isPro: boolean, tier: "starter"|"growth"|"scale" } | null}
 *           null when the plan key maps to an unset RAZORPAY_PLAN_ID_* env var.
 */
export function planFromRequest(requestedPlan, planIds = getRazorpayPlanIds()) {
  const plan = String(requestedPlan || "").trim().toLowerCase();
  const pick = (id, isPro, tier = "starter") => (id ? { planId: id, isPro, tier } : null);
  if (plan === "pro_scale") return pick(planIds.scale, true, "scale");
  if (plan === "pro_growth") return pick(planIds.growth, true, "growth");
  if (plan === "pro" || plan === "pro_starter") return pick(planIds.starter, true);
  if (!plan || plan === "base") return pick(planIds.base, false);
  return null;
}

/**
 * Reverse map: a Razorpay subscription's plan_id → Replyr plan flags.
 * Unknown/absent plan IDs resolve to base (not Pro) — never a guess upward.
 */
export function planTierFromPlanId(planId, planIds = getRazorpayPlanIds()) {
  const id = String(planId || "").trim();
  if (id && id === planIds.scale) return { isPro: true, proTier: "scale" };
  if (id && id === planIds.growth) return { isPro: true, proTier: "growth" };
  if (id && planIds.pro.includes(id)) return { isPro: true, proTier: "starter" };
  return { isPro: false, proTier: "starter" };
}

// --- Webhook signature verification -------------------------------------------

/**
 * Verify X-Razorpay-Signature: HMAC-SHA256 over the RAW request body with the
 * webhook secret configured in the Razorpay dashboard. Timing-safe compare.
 * @param {string|Buffer} rawBody - exact bytes Razorpay sent
 */
export function verifyRazorpayWebhookSignature(rawBody, signature, secret) {
  if (!rawBody || !signature || !secret) return false;
  try {
    const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// --- Webhook event normalization ----------------------------------------------

/**
 * Normalize a Razorpay webhook payload into the flat shape the handler works
 * with. Subscription entities carry `notes` (where we stamped accountId);
 * authenticated/charged events also carry a payment entity with the payer's
 * amount + email for the email-fallback account match.
 */
export function normalizeRazorpayEvent(event) {
  if (!event || typeof event !== "object" || !event.event) return null;
  const sub = event.payload?.subscription?.entity || null;
  const payment = event.payload?.payment?.entity || null;
  const notes = sub?.notes || {};
  return {
    type: event.event || "",
    subscription: sub
      ? {
          id: sub.id || null,
          planId: sub.plan_id || null,
          status: sub.status || null,
          customerId: sub.customer_id || null,
          notes,
          oldSubscriptionId: notes.old_subscription_id || null,
          currentEnd: sub.current_end || null,
          endedAt: sub.ended_at || null
        }
      : null,
    payment: payment
      ? {
          id: payment.id || null,
          status: payment.status || null,
          amount: typeof payment.amount === "number" ? payment.amount : null,
          currency: payment.currency || "INR",
          email: payment.email || null
        }
      : null
  };
}

// --- Duplicate/plan-change guard (successor to billingGuard.js) --------------

/**
 * Classify a checkout attempt against the account's existing live Razorpay
 * subscription (fetched via GET /subscriptions/:id), before creating a new one.
 *
 * - "first":       no existing subscription that is billing normally.
 * - "duplicate":   an existing authenticated/active subscription already has
 *                  this plan → 409, never a second mandate.
 * - "plan_change": a live subscription exists on a different plan → the
 *                  checkout proceeds; the OLD subscription id is stamped into
 *                  the new subscription's notes and is cancelled by the
 *                  webhook once the new subscription authenticates. pending/
 *                  halted subscriptions are also superseded this way — that
 *                  is how a customer with a dead mandate re-subscribes.
 */
export function classifyCheckoutAttempt({ existing = null, requestedPlanId = null } = {}) {
  if (!existing || !BILLING_STATUSES.has(existing.status)) return { kind: "first" };
  if (existing.plan_id === requestedPlanId) return { kind: "duplicate" };
  return { kind: "plan_change", oldSubscriptionId: existing.id };
}

/** Cancel one subscription, swallowing (and logging) any failure. Never throws. */
export async function cancelSubscriptionQuietly(client, subscriptionId, { logger = console, atCycleEnd = false } = {}) {
  try {
    if (!client?.cancelSubscription || !subscriptionId) return false;
    await client.cancelSubscription(subscriptionId, { atCycleEnd });
    return true;
  } catch (err) {
    logger?.warn?.({ err, subscriptionId }, "Razorpay: subscription cancel failed");
    return false;
  }
}

// --- API client ---------------------------------------------------------------

export class RazorpayApiError extends Error {
  constructor(status, data) {
    const desc = data?.error?.description || data?.error?.code || `HTTP ${status}`;
    super(`Razorpay API error (${status}): ${desc}`);
    this.status = status;
    this.description = desc;
  }
}

/**
 * Minimal Razorpay client from env keys. Returns null when keys are unset —
 * callers treat that as "billing not configured" (subscribe page shows the
 * contact fallback). No SDK: native fetch + HTTP Basic.
 */
export function razorpayClient(env = process.env) {
  const keyId = (env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET || "").trim();
  if (!keyId || !keySecret) return null;
  // RAZORPAY_API_BASE is a local-MOCK/staging override used by the
  // integration suite only; unset it everywhere else.
  const apiBase = (env.RAZORPAY_API_BASE || DEFAULT_RAZORPAY_API_BASE).replace(/\/+$/, "");
  const auth = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;
  const api = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new RazorpayApiError(res.status, data);
    return data;
  };
  return {
    createSubscription: (params) => api("/subscriptions", { method: "POST", body: params }),
    getSubscription: (id) => api(`/subscriptions/${encodeURIComponent(id)}`),
    updateSubscription: (id, patch) => api(`/subscriptions/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
    cancelSubscription: (id, { atCycleEnd = false } = {}) =>
      api(`/subscriptions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: { cancel_at_cycle_end: !!atCycleEnd } }),
    listSubscriptions: ({ count = 100, skip = 0 } = {}) => api(`/subscriptions?count=${count}&skip=${skip}`)
  };
}
