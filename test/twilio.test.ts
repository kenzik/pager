import { describe, expect, test } from "bun:test";
import twilio from "twilio";
import { isValidTwilioRequest, twilioSignature } from "../src/twilio";
import { voiceTwiml } from "../src/index";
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

describe("voice TwiML", () => {
  const env = (vars: Partial<Env>) => ({ GREETING_AUDIO: "", GREETING: "", GREETING_VOICE: "", GREETING_PAUSE: "0", MAX_LENGTH: "180", ...vars }) as unknown as Env;
  const reqUrl = new URL("https://pager.example.workers.dev/voice");

  test("no greeting by default, configured max length, from/to in callback", () => {
    const out = voiceTwiml(env({}), reqUrl, { From: "+15551234567", To: "+15557654321" });
    expect(out).not.toContain("<Say>");
    expect(out).toContain('maxLength="180"');
    expect(out).toContain('action="https://pager.example.workers.dev/done"');
    expect(out).toContain("recording?from=%2B15551234567&amp;to=%2B15557654321");
    expect(out.endsWith("<Hangup/>")).toBe(true);
  });
  test("optional greeting is escaped; bad MAX_LENGTH falls back", () => {
    const out = voiceTwiml(env({ GREETING: "Leave a msg <now> & go" , MAX_LENGTH: "abc" } as Partial<Env>), reqUrl, {});
    expect(out).toContain("<Say>Leave a msg &lt;now&gt; &amp; go</Say>");
    expect(out).toContain('maxLength="180"');
  });
  test("pause then voiced greeting", () => {
    const out = voiceTwiml(env({ GREETING: "Hi", GREETING_VOICE: "Google.en-GB-Chirp3-HD-Aoede", GREETING_PAUSE: "2" } as Partial<Env>), reqUrl, {});
    expect(out.startsWith('<Pause length="2"/><Say voice="Google.en-GB-Chirp3-HD-Aoede">Hi</Say><Record')).toBe(true);
  });
  test("audio greeting plays instead of Say, after pause", () => {
    const out = voiceTwiml(env({ GREETING_AUDIO: "/greeting.mp3", GREETING: "Hi", GREETING_VOICE: "Google.en-GB-Chirp3-HD-Aoede", GREETING_PAUSE: "2" } as Partial<Env>), reqUrl, {});
    expect(out.startsWith('<Pause length="2"/><Play>https://pager.example.workers.dev/greeting.mp3</Play><Record')).toBe(true);
    expect(out).not.toContain("<Say");
  });
  test("no pause or voice attr when unset; no pause without greeting", () => {
    expect(voiceTwiml(env({ GREETING: "Hi" } as Partial<Env>), reqUrl, {}).startsWith("<Say>Hi</Say>")).toBe(true);
    expect(voiceTwiml(env({ GREETING_PAUSE: "3" } as Partial<Env>), reqUrl, {})).not.toContain("<Pause");
  });
});
