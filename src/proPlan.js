/**
 * Replyr Pro plans: three tiers, kept as-is (decided Dec 19, 2026; see
 * replyr-pro-sms-pricing-model.md) — Starter, Growth, Scale. The included SMS
 * allowance counts credits (1 credit = 1 SMS segment, see smsSegments.js).
 *
 * Razorpay migration (Dec 2026): overage credits ACCRUE ONLY — Razorpay has no
 * equivalent of Stripe invoice items, so nothing is auto-charged. Credits past
 * the included amount accrue in the pro_sms_overage ledger (visible in admin
 * and /pro/sms-status); settle them manually or wire a charging strategy
 * later. OVERAGE_PAISE_PER_CREDIT is the display estimate for that ledger
 * (₹2.50 ≈ the old 3¢ rate); no code charges it today.
 */

export const PRO_SMS_TIERS = {
  starter: { includedSms: 500 },
  growth: { includedSms: 1500 },
  scale: { includedSms: 10000 }
};

export const OVERAGE_PAISE_PER_CREDIT = 250;

// Starter-tier included credits; kept for callers that need a default.
export const INCLUDED_SMS_CREDITS = PRO_SMS_TIERS.starter.includedSms;

/** Normalize a stored tier value; unknown values fall back to starter. */
export function normalizeProTier(value) {
  const tier = String(value || "starter").trim().toLowerCase();
  return PRO_SMS_TIERS[tier] ? tier : "starter";
}

/** Included SMS credits per month for a tier. */
export function getIncludedSmsForTier(tier) {
  return PRO_SMS_TIERS[normalizeProTier(tier)].includedSms;
}

export function getCurrentMonthKey(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/**
 * Overage portion of one send, derived from the atomic usage counter:
 * credits landing beyond the tier's included allowance. Concurrent sends
 * partition exactly because each derives from its own post-increment count.
 */
export function overageCreditsForSend(newCount, credits, includedCredits) {
  return (
    Math.max(0, newCount - includedCredits) -
    Math.max(0, newCount - credits - includedCredits)
  );
}
