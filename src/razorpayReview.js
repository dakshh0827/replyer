// TODO: Remove after Razorpay KYC approval
//
// Temporary sign-in for Razorpay KYC website reviewers. The app only supports
// Google OAuth, so reviewers get a static email/password (RAZORPAY_REVIEW_*)
// that, on success, mints the normal replyr_session cookie for a dedicated
// reviewer business record — dashboard/checkout work like any real account.
// With both env vars unset, the route and the login-page redirect 404/skip:
// flip the creds off and this module goes inert.
//
// Cleanup: delete this file, the registerRazorpayReview/redirect calls in
// index.js, the guard in reviewFeed.js, and the two env vars.

import express from "express";
import rateLimit from "express-rate-limit";
import { setSessionCookie, readSessionAccountId, timingSafeEqualStr } from "./sessionAuth.js";
import { darkShellHtml, escapeHtml } from "./views/shell.js";
import { getBusiness, upsertBusiness } from "./businesses.js";

const REVIEW_ACCOUNT_ID = "razorpay-reviewer";
const REVIEW_LOCATION_ID = "reviewer-location"; // businesses.location_id is NOT NULL
const KYC_COOKIE = "replyr_razorpay_kyc";
const KYC_COOKIE_MAX_AGE = 60 * 60; // 1h to reach the form while browsing first

/** Reviewer creds; null when unset -> whole feature is disabled. */
function reviewCredentials() {
  const email = process.env.RAZORPAY_REVIEW_EMAIL?.trim().toLowerCase() || "";
  const password = process.env.RAZORPAY_REVIEW_PASSWORD?.trim() || "";
  return email && password ? { email, password } : null;
}

/** True for the fixed reviewer account (used by reviewFeed to skip Google API calls). */
export function isRazorpayReviewAccount(accountId) {
  return reviewCredentials() != null && accountId === REVIEW_ACCOUNT_ID;
}

/** True if the Referer header host is razorpay.com or a subdomain of it. */
function isRazorpayReferer(req) {
  const raw = req.headers.referer || "";
  try {
    const host = new URL(raw).hostname;
    return /(^|\.)razorpay\.com$/.test(host);
  } catch {
    return false;
  }
}

/** True when the request came from Razorpay: ?ref=razorpay / ?reviewer=razorpay,
 *  a razorpay.com referer, or the cookie stamped by an earlier match. */
export function isRazorpayReviewerTraffic(req) {
  if (!reviewCredentials()) return false; // unconfigured -> never redirect
  if (isRazorpayReferer(req)) return true;
  const q = String(req.query.ref || req.query.reviewer || "").trim().toLowerCase();
  if (q === "razorpay") return true;
  return (req.headers.cookie || "").includes(`${KYC_COOKIE}=`);
}

/**
 * Middleware for the public login entries (/, /signup, /dashboard): route
 * unauthenticated Razorpay KYC visitors to /razorpay-review and stamp the
 * short-lived routing cookie. Everyone else passes through untouched.
 */
export function redirectRazorpayReviewers(req, res, next) {
  try {
    if (readSessionAccountId(req)) return next(); // already signed in
    if (isRazorpayReviewerTraffic(req)) {
      res.append(
        "Set-Cookie",
        `${KYC_COOKIE}=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=${KYC_COOKIE_MAX_AGE}`
      );
      return res.redirect("/razorpay-review");
    }
    next();
  } catch {
    next(); // never break normal traffic for this
  }
}

function reviewLoginHtml(errorMsg) {
  const error = errorMsg
    ? `<div class="callout" role="alert"><p><strong>${escapeHtml(errorMsg)}</strong> Please try again.</p></div>`
    : "";
  const bodyHtml = `
  <h1>Sign in</h1>
  ${error}
  <form method="POST" action="/razorpay-review" style="margin-top:12px">
    <label for="email" style="display:block;font-size:13px;font-weight:600;color:var(--text);margin:14px 0 6px">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required
      style="width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:10px;color:var(--text);font-family:'DM Sans',sans-serif;font-size:14px;padding:11px 13px">
    <label for="password" style="display:block;font-size:13px;font-weight:600;color:var(--text);margin:14px 0 6px">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required
      style="width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:10px;color:var(--text);font-family:'DM Sans',sans-serif;font-size:14px;padding:11px 13px">
    <button type="submit" class="doc-btn" style="border:none;cursor:pointer;margin-top:22px;width:100%;justify-content:center">Sign In</button>
  </form>`;
  return darkShellHtml({ title: "Replyr – Sign in", bodyHtml, narrow: true });
}

const reviewLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Try again later." }
});

export function registerRazorpayReview(app) {
  // Standalone page; deliberately not linked from any nav, footer, or login UI.
  app.get("/razorpay-review", (req, res) => {
    const creds = reviewCredentials();
    if (!creds) return res.status(404).send("Not found");
    const sid = readSessionAccountId(req);
    if (sid) return res.redirect(`/connected?accountId=${encodeURIComponent(sid)}`);
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(reviewLoginHtml(""));
  });

  app.post(
    "/razorpay-review",
    reviewLoginLimiter,
    express.urlencoded({ extended: false }),
    async (req, res, next) => {
      try {
        const creds = reviewCredentials();
        if (!creds) return res.status(404).send("Not found");
        const email = String(req.body?.email || "").trim().toLowerCase();
        const password = String(req.body?.password || "");
        const ok =
          timingSafeEqualStr(email, creds.email) && timingSafeEqualStr(password, creds.password);
        if (!ok) {
          req.log?.warn({ ip: req.ip }, "Razorpay review login: bad credentials");
          res.set("Content-Type", "text/html; charset=utf-8");
          return res.status(401).send(reviewLoginHtml("Incorrect email or password."));
        }
        // Ensure the reviewer business row exists so every dashboard/query
        // path behaves like a real account. locationId is a sentinel (DB
        // requires NOT NULL); reviewFeed short-circuits Google for it.
        const existing = await getBusiness(REVIEW_ACCOUNT_ID);
        await upsertBusiness({
          accountId: REVIEW_ACCOUNT_ID,
          locationId: existing?.locationId || REVIEW_LOCATION_ID,
          name: existing?.name || "Razorpay Review (Demo)"
        });
        setSessionCookie(res, REVIEW_ACCOUNT_ID);
        res.redirect(`/connected?accountId=${encodeURIComponent(REVIEW_ACCOUNT_ID)}`);
      } catch (err) {
        next(err);
      }
    }
  );
}
