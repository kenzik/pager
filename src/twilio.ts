// Twilio request validation + REST helpers.
// Signature spec: https://www.twilio.com/docs/usage/security#validating-requests

import { httpError, RecordingGoneError } from "./errors";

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
  if (res.status === 404) throw new RecordingGoneError("Twilio recording media not found (404)");
  if (!res.ok) throw httpError(`Twilio recording fetch failed: ${res.status}`, res.status);
  return res.arrayBuffer();
}

export async function deleteRecording(env: Env, recordingSid: string): Promise<void> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Recordings/${recordingSid}.json`;
  const res = await fetch(url, { method: "DELETE", headers: { Authorization: basicAuth(env) } });
  if (!res.ok && res.status !== 404) throw new Error(`Twilio recording delete failed: ${res.status}`);
}

/**
 * Number of recordings on a call (any status). Needs the key permission
 * /twilio/voice/calls.recordings/list (Twilio error 8021 without it). A recording exists from the moment <Record> starts.
 */
export async function countCallRecordings(env: Env, callSid: string): Promise<number> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls/${encodeURIComponent(callSid)}/Recordings.json?PageSize=20`;
  const res = await fetch(url, { headers: { Authorization: basicAuth(env) } });
  if (!res.ok) throw httpError(`Twilio call recordings list failed: ${res.status}`, res.status);
  const json = (await res.json()) as { recordings?: unknown[] };
  return json.recordings?.length ?? 0;
}

export interface FetchedMedia {
  data: ArrayBuffer;
  contentType: string;
}

/**
 * MMS attachment (MediaUrl{N}). Twilio requires Basic auth on media and redirects to a short-lived
 * CDN URL. Needs the key permission /twilio/messaging/messages.media/read.
 */
export async function fetchMedia(env: Env, url: string, contentType: string): Promise<FetchedMedia> {
  // Follow the CDN redirect ourselves so the API credentials are never sent to another host.
  let res = await fetch(url, { headers: { Authorization: basicAuth(env) }, redirect: "manual" });
  const location = res.headers.get("Location");
  if (res.status >= 300 && res.status < 400 && location) {
    res = await fetch(new URL(location, url), { redirect: "follow" });
  }
  if (!res.ok) throw httpError(`Twilio media fetch failed: ${res.status}`, res.status);
  // Twilio's MediaContentType{N} is authoritative; the CDN may answer a generic type.
  const generic = !contentType || contentType === "application/octet-stream";
  return { data: await res.arrayBuffer(), contentType: generic ? (res.headers.get("Content-Type") ?? contentType) : contentType };
}

/** Deletes a message (and its media). Needs /twilio/messaging/messages/delete. 404 = already gone. */
export async function deleteMessage(env: Env, messageSid: string): Promise<void> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages/${encodeURIComponent(messageSid)}.json`;
  const res = await fetch(url, { method: "DELETE", headers: { Authorization: basicAuth(env) } });
  if (!res.ok && res.status !== 404) throw new Error(`Twilio message delete failed: ${res.status}`);
}
