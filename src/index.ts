// pager: Twilio call -> voicemail -> Whisper transcript -> Telegram DM.
//
//   POST /voice      Twilio "A call comes in" webhook. Returns TwiML: greeting? + <Record>.
//   POST /done       <Record action>. Hangs up (prevents Twilio re-requesting /voice).
//   POST /recording  recordingStatusCallback. Fetch MP3 -> transcribe -> Telegram -> delete.

import { Buffer } from "node:buffer";
import { deleteRecording, fetchRecordingMp3, isValidTwilioRequest } from "./twilio";
import { sendVoicemail } from "./telegram";
import { localTime, parseSchedule, pickRule } from "./schedule";
import { GREETING_FILES } from "./greetings.generated";
import { GREETING_SCHEDULE, TIMEZONE } from "./greeting-schedule";

const WHISPER = "@cf/openai/whisper-large-v3-turbo";
const DEFAULT_MAX_LENGTH = 180;

function log(level: "info" | "warn" | "error", msg: string, data: Record<string, unknown> = {}): void {
  console[level](JSON.stringify({ level, msg, ...data }));
}

function xml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function twiml(body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, {
    headers: { "Content-Type": "text/xml" },
  });
}

function maxLength(env: Env): number {
  const n = Number.parseInt(env.MAX_LENGTH, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 14400) : DEFAULT_MAX_LENGTH;
}

export interface Greeting {
  audio?: string;
  say?: string;
  source: string; // slot id, or "default"
}

/** Uniform float in [0, 1). */
function secureRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
}

/** Worker-hosted paths are checked against static assets; full URLs are trusted. */
async function audioAvailable(env: Env, audio: string, requestUrl: URL): Promise<boolean> {
  if (!audio.startsWith("/")) return true;
  try {
    const res = await env.ASSETS.fetch(new URL(audio, requestUrl), { method: "HEAD" });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Greeting for `now`. Tries the matching slot, then "default":
 *   random file from public/greetings/<id>/ (+ the slot's explicit `audio` that exists)
 *   -> the slot's `say` text (default slot: GREETING)  -> next slot.
 * So an empty folder or missing file never breaks a call.
 */
export interface GreetingOptions {
  now?: Date;
  schedule?: unknown; // validated by parseSchedule
  timeZone?: string;
  files?: Record<string, string[]>;
  random?: () => number;
}

export async function chooseGreeting(env: Env, requestUrl: URL, opts: GreetingOptions = {}): Promise<Greeting | undefined> {
  const {
    now = new Date(),
    schedule = GREETING_SCHEDULE,
    timeZone = TIMEZONE,
    files = GREETING_FILES,
    random = secureRandom,
  } = opts;
  const slots: { id: string; audio: string[]; say?: string }[] = [];
  const { rules, errors } = parseSchedule(schedule);
  if (errors.length) log("warn", "invalid greeting schedule rules skipped", { errors });
  try {
    const rule = pickRule(rules, localTime(now, timeZone));
    if (rule) slots.push({ id: rule.id, audio: rule.audio ?? [], say: rule.say });
  } catch (err) {
    log("error", "greeting schedule failed; using default", { error: String(err), timezone: timeZone });
  }
  slots.push({ id: "default", audio: [], say: env.GREETING.trim() || undefined });

  for (const slot of slots) {
    const pool = [...(files[slot.id] ?? [])];
    for (const audio of slot.audio) {
      if (await audioAvailable(env, audio, requestUrl)) pool.push(audio);
      else log("warn", "greeting audio not found", { slot: slot.id, audio });
    }
    if (pool.length) return { audio: pool[Math.floor(random() * pool.length)], source: slot.id };
    if (slot.say) return { say: slot.say, source: slot.id };
    log("warn", "no greeting for slot; falling back", { slot: slot.id });
  }
  return undefined;
}

/** Optional <Pause> + <Play>/<Say> before the beep. No greeting = beep immediately. */
function greetingTwiml(env: Env, requestUrl: URL, greeting: Greeting | undefined): string {
  if (!greeting) return "";
  const pause = Number.parseInt(env.GREETING_PAUSE, 10);
  const pauseXml = Number.isFinite(pause) && pause > 0 ? `<Pause length="${Math.min(pause, 30)}"/>` : "";
  if (greeting.audio) return `${pauseXml}<Play>${xml(new URL(greeting.audio, requestUrl).toString())}</Play>`;
  const voice = env.GREETING_VOICE.trim();
  const voiceAttr = voice ? ` voice="${xml(voice)}"` : "";
  return `${pauseXml}<Say${voiceAttr}>${xml(greeting.say ?? "")}</Say>`;
}

export function voiceTwiml(
  env: Env,
  requestUrl: URL,
  params: Record<string, string>,
  greeting: Greeting | undefined,
): string {
  // From/To aren't in Twilio's recording callback, so carry them in the (signed) callback URL.
  const callback = new URL("/recording", requestUrl);
  callback.searchParams.set("from", params.From ?? "unknown");
  callback.searchParams.set("to", params.To ?? "");
  const action = new URL("/done", requestUrl);

  return (
    greetingTwiml(env, requestUrl, greeting) +
    `<Record playBeep="true" maxLength="${maxLength(env)}"` +
    ` action="${xml(action.toString())}"` +
    ` recordingStatusCallback="${xml(callback.toString())}"` +
    ` recordingStatusCallbackEvent="completed"/>` +
    `<Hangup/>`
  );
}

async function transcribe(env: Env, audio: ArrayBuffer): Promise<string> {
  try {
    const result = await env.AI.run(WHISPER, { audio: Buffer.from(audio).toString("base64") });
    return result.text?.trim() || "(no speech detected)";
  } catch (err) {
    log("error", "transcription failed", { error: String(err) });
    return "(transcription failed)";
  }
}

async function handleRecording(env: Env, params: Record<string, string>, url: URL): Promise<void> {
  const { RecordingSid: sid, RecordingUrl: recordingUrl, RecordingStatus: status } = params;
  const ctx = { recordingSid: sid, callSid: params.CallSid };
  if (status !== "completed" || !sid || !recordingUrl) {
    log("warn", "recording not completed, skipping", { ...ctx, status });
    return;
  }

  try {
    const audio = await fetchRecordingMp3(env, recordingUrl);
    const transcript = await transcribe(env, audio);
    await sendVoicemail(env, {
      from: url.searchParams.get("from") ?? "unknown",
      durationSec: params.RecordingDuration ?? "?",
      transcript,
      audio,
    });
    log("info", "voicemail delivered", { ...ctx, bytes: audio.byteLength });
  } catch (err) {
    // Delivery failed: keep the recording in Twilio so nothing is lost.
    log("error", "voicemail delivery failed; recording kept in Twilio", { ...ctx, error: String(err) });
    return;
  }

  try {
    await deleteRecording(env, sid);
    log("info", "recording deleted from Twilio", ctx);
  } catch (err) {
    log("error", "recording delete failed", { ...ctx, error: String(err) });
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const routes = ["/voice", "/done", "/recording"];
    if (request.method !== "POST" || !routes.includes(url.pathname)) {
      return new Response("Not found", { status: 404 });
    }

    const params: Record<string, string> = {};
    for (const [key, value] of await request.formData()) {
      if (typeof value === "string") params[key] = value;
    }

    const signature = request.headers.get("X-Twilio-Signature");
    if (!(await isValidTwilioRequest(env.TWILIO_AUTH_TOKEN, request.url, params, signature))) {
      log("warn", "invalid Twilio signature", { path: url.pathname });
      return new Response("Forbidden", { status: 403 });
    }

    switch (url.pathname) {
      case "/voice": {
        const greeting = await chooseGreeting(env, url);
        log("info", "incoming call", {
          callSid: params.CallSid,
          greeting: greeting?.source ?? "none",
          audio: greeting?.audio,
        });
        return twiml(voiceTwiml(env, url, params, greeting));
      }
      case "/done":
        return twiml("<Hangup/>");
      default:
        // Ack Twilio immediately; do the slow work after the response.
        ctx.waitUntil(handleRecording(env, params, url));
        return new Response(null, { status: 204 });
    }
  },
} satisfies ExportedHandler<Env>;
