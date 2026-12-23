import { describe, expect, test } from "bun:test";
import twilio from "twilio";
import { isValidTwilioRequest, twilioSignature } from "../src/twilio";
import { timingSafeEqual } from "node:crypto";

// Workers-only extension; provide it under Bun.
(crypto.subtle as any).timingSafeEqual ??= (a: ArrayBufferView, b: ArrayBufferView) =>
  timingSafeEqual(a as Uint8Array, b as Uint8Array);

const token = "test_auth_token";
const url = "https://pager.example.workers.dev/recording?from=%2B15551234567&to=%2B15557654321";
const params = { RecordingSid: "RE123", RecordingUrl: "https://api.twilio.com/x", RecordingStatus: "completed", CallSid: "CA1" };

describe("twilio signature", () => {
  test("matches the official twilio library", async () => {
    expect(await twilioSignature(token, url, params)).toBe(twilio.getExpectedTwilioSignature(token, url, params));
  });
  test("accepts valid, rejects tampered/missing", async () => {
    const sig = twilio.getExpectedTwilioSignature(token, url, params);
    expect(await isValidTwilioRequest(token, url, params, sig)).toBe(true);
    expect(await isValidTwilioRequest(token, url, { ...params, RecordingSid: "RE999" }, sig)).toBe(false);
    expect(await isValidTwilioRequest(token, url.replace("%2B1555", "%2B1666"), params, sig)).toBe(false);
    expect(await isValidTwilioRequest(token, url, params, null)).toBe(false);
  });
});


describe("fetchMedia", () => {
  test("follows the CDN redirect without sending credentials", async () => {
    const { fetchMedia } = await import("../src/twilio");
    const realFetch = globalThis.fetch;
    const seen: { url: string; auth: string | null }[] = [];
    globalThis.fetch = (async (u: string | URL, init: RequestInit = {}) => {
      const auth = new Headers(init.headers).get("Authorization");
      seen.push({ url: String(u), auth });
      if (String(u).startsWith("https://api.twilio.com"))
        return new Response(null, { status: 307, headers: { Location: "https://cdn.example/x.jpg?sig=1" } });
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/jpeg" } });
    }) as typeof fetch;
    try {
      const env = { TWILIO_API_KEY_SID: "SK1", TWILIO_API_KEY_SECRET: "s" } as Env;
      const url = "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/MM1/Media/ME1";
      const m = await fetchMedia(env, url, "image/png");
      expect(m.data.byteLength).toBe(3);
      expect(m.contentType).toBe("image/png"); // webhook type wins
      expect((await fetchMedia(env, url, "application/octet-stream")).contentType).toBe("image/jpeg");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen[0].auth).toStartWith("Basic ");
    expect(seen.length).toBe(4);
    expect(seen[1]).toEqual({ url: "https://cdn.example/x.jpg?sig=1", auth: null });
  });
});
