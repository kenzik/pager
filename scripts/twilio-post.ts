#!/usr/bin/env bun
// Send a correctly signed Twilio-style POST to a running pager (default: wrangler dev).
// Usage: bun scripts/twilio-post.ts <path?query> [key=value ...]
//   bun scripts/twilio-post.ts /voice From=+15551234567 To=+15557654321 CallSid=CA1
// Env: PAGER_URL (default http://localhost:8787), TWILIO_AUTH_TOKEN (default: read from .dev.vars)
import twilio from "twilio";

const [path = "/voice", ...pairs] = process.argv.slice(2);
const base = process.env.PAGER_URL ?? "http://localhost:8787";
let token = process.env.TWILIO_AUTH_TOKEN;
if (!token) {
  const devVars = await Bun.file(new URL("../.dev.vars", import.meta.url)).text();
  token = devVars.match(/^TWILIO_AUTH_TOKEN=(.*)$/m)?.[1]?.trim();
}
if (!token) throw new Error("TWILIO_AUTH_TOKEN not set and not in .dev.vars");

const params = Object.fromEntries(pairs.map((p) => p.split(/=(.*)/s).slice(0, 2)));
const url = new URL(path, base).toString();
const res = await fetch(url, {
  method: "POST",
  headers: { "X-Twilio-Signature": twilio.getExpectedTwilioSignature(token, url, params) },
  body: new URLSearchParams(params),
});
console.log(res.status, await res.text());
