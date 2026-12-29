// TODO: Remove after Razorpay KYC approval — TEMPORARY smoke test for /razorpay-review.
// Uses the file store (repo-root businesses.json); delete this file after running.
import assert from "node:assert";
import "dotenv/config"; // load the real reviewer credentials from .env
import express from "express";
import fs from "node:fs";

const REPO = "/home/dakshh04/Downloads/review-reply-service-main";

process.env.REPLYR_SESSION_SECRET = "test-secret";
process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL; // file store, never the real DB
const EMAIL = process.env.RAZORPAY_REVIEW_EMAIL;
const PASS = process.env.RAZORPAY_REVIEW_PASSWORD;
if (!EMAIL || !PASS) throw new Error("RAZORPAY_REVIEW_EMAIL/PASSWORD must be set in .env");

const mod = await import(`${REPO}/src/razorpayReview.js`);
const { registerRazorpayReview, redirectRazorpayReviewers } = mod;

const app = express();
app.set("trust proxy", 1);
registerRazorpayReview(app);
app.get("/", redirectRazorpayReviewers, (_req, res) => res.send("home-ok"));
app.get("/signup", redirectRazorpayReviewers, (_req, res) => res.send("signup-ok"));

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const results = [];
const t = (name, fn) =>
  fn().then(() => results.push(`PASS ${name}`)).catch((e) => {
    results.push(`FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  });

// --- 1. Unconfigured (env creds unset): route dead, middleware inert ---
await t("unconfigured GET/POST -> 404, no redirect", async () => {
  delete process.env.RAZORPAY_REVIEW_EMAIL;
  delete process.env.RAZORPAY_REVIEW_PASSWORD;
  const r = await fetch(`${base}/razorpay-review`);
  assert.equal(r.status, 404);
  const p = await fetch(`${base}/razorpay-review`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "email=x&password=y"
  });
  assert.equal(p.status, 404);
  const h = await fetch(`${base}/?ref=razorpay`, { redirect: "manual" });
  assert.equal(h.status, 200); // no redirect when unconfigured
});

// --- 2. Configured: page renders ---
await t("configured GET -> 200 form", async () => {
  process.env.RAZORPAY_REVIEW_EMAIL = EMAIL;
  process.env.RAZORPAY_REVIEW_PASSWORD = PASS;
  const r = await fetch(`${base}/razorpay-review`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Sign In/);
  assert.match(html, /name="email"/);
  assert.match(html, /name="password"/);
  assert.match(html, /action="\/razorpay-review"/);
});

// --- 3. Bad credentials -> 401 + error re-render ---
await t("POST wrong password -> 401", async () => {
  const r = await fetch(`${base}/razorpay-review`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `email=${encodeURIComponent(EMAIL)}&password=wrong`
  });
  assert.equal(r.status, 401);
  assert.match(await r.text(), /Incorrect email or password/);
});

// --- 4. Good credentials -> session cookie + redirect to dashboard ---
let sessionCookie = "";
await t("POST good creds -> 302 + session", async () => {
  const r = await fetch(`${base}/razorpay-review`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `email=${encodeURIComponent(EMAIL)}&password=${encodeURIComponent(PASS)}`
  });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/connected?accountId=razorpay-reviewer");
  const cookies = r.headers.getSetCookie().join("\n");
  assert.match(cookies, /replyr_session=/);
  sessionCookie = cookies.split("\n").find((c) => c.startsWith("replyr_session=")).split(";")[0];
  // reviewer business row created in file store
  const data = JSON.parse(fs.readFileSync(`${REPO}/businesses.json`, "utf8"));
  assert.ok(data["razorpay-reviewer::reviewer-location"], "business row exists");
  assert.ok(data["razorpay-reviewer::reviewer-location"].trialEndsAt, "trial backfilled");
});

// --- 5. Redirect triggers on the public login entries ---
await t("?ref=razorpay -> redirect + kyc cookie", async () => {
  const r = await fetch(`${base}/?ref=razorpay`, { redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/razorpay-review");
  assert.match(r.headers.getSetCookie().join("\n"), /replyr_razorpay_kyc=1/);
});
await t("?reviewer=razorpay on /signup -> redirect", async () => {
  const r = await fetch(`${base}/signup?reviewer=razorpay`, { redirect: "manual" });
  assert.equal(r.status, 302);
});
await t("razorpay.com referer -> redirect", async () => {
  const r = await fetch(`${base}/`, {
    redirect: "manual",
    headers: { Referer: "https://dashboard.razorpay.com/team" }
  });
  assert.equal(r.status, 302);
});
await t("kyc cookie alone -> still routed", async () => {
  const r = await fetch(`${base}/`, {
    redirect: "manual",
    headers: { Cookie: "replyr_razorpay_kyc=1" }
  });
  assert.equal(r.status, 302);
});

// --- 6. Normal users untouched ---
await t("no trigger -> normal 200", async () => {
  const r = await fetch(`${base}/`, { redirect: "manual" });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "home-ok");
});
await t("lookalike referer NOT redirected", async () => {
  const r = await fetch(`${base}/`, {
    redirect: "manual",
    headers: { Referer: "https://razorpay.com.evil.example/" }
  });
  assert.equal(r.status, 200);
});
await t("other ref param NOT redirected", async () => {
  const r = await fetch(`${base}/?ref=google`, { redirect: "manual" });
  assert.equal(r.status, 200);
});

// --- 7. Authenticated visitor with trigger is left alone ---
await t("signed-in visitor skips redirect", async () => {
  const r = await fetch(`${base}/?ref=razorpay`, {
    redirect: "manual",
    headers: { Cookie: sessionCookie }
  });
  assert.equal(r.status, 200);
});
await t("signed-in reviewer hitting form -> sent to dashboard", async () => {
  const r = await fetch(`${base}/razorpay-review`, {
    redirect: "manual",
    headers: { Cookie: sessionCookie }
  });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/connected?accountId=razorpay-reviewer");
});

server.close();
console.log(results.join("\n"));
console.log(results.some((r) => r.startsWith("FAIL")) ? "SOME FAILED" : "ALL PASSED");
