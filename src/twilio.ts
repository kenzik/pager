// Twilio request validation + REST helpers.
// Signature spec: https://www.twilio.com/docs/usage/security#validating-requests

const encoder = new TextEncoder();

/** Expected X-Twilio-Signature for a form-encoded POST: HMAC-SHA1(url + sorted key/value pairs), base64. */
export async function twilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): Promise<string> {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

export async function isValidTwilioRequest(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | null,
): Promise<boolean> {
  if (!signature) return false;
  const expected = encoder.encode(await twilioSignature(authToken, url, params));
  const actual = encoder.encode(signature);
  if (expected.byteLength !== actual.byteLength) return false;
  return crypto.subtle.timingSafeEqual(expected, actual);
}

// REST calls use a restricted API key (recordings/read + recordings/delete).
// The Auth Token is used only for webhook signature validation.
function basicAuth(env: Env): string {
  return `Basic ${btoa(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`)}`;
}

export async function fetchRecordingMp3(env: Env, recordingUrl: string): Promise<ArrayBuffer> {
  const res = await fetch(`${recordingUrl}.mp3`, { headers: { Authorization: basicAuth(env) } });
  if (!res.ok) throw new Error(`Twilio recording fetch failed: ${res.status}`);
  return res.arrayBuffer();
}

export async function deleteRecording(env: Env, recordingSid: string): Promise<void> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.json`;
  const res = await fetch(url, { method: "DELETE", headers: { Authorization: basicAuth(env) } });
  if (!res.ok && res.status !== 404) throw new Error(`Twilio recording delete failed: ${res.status}`);
}
