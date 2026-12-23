// pager: Twilio call -> voicemail -> Whisper transcript -> Telegram DM.
//
//   POST /voice      Twilio "A call comes in" webhook. Returns TwiML: greeting? + <Record>.
//   POST /done       <Record action>. Hangs up (prevents Twilio re-requesting /voice).
//   POST /recording  recordingStatusCallback: completed -> voicemail job, absent -> missed-call job.
//   POST /sms        The number's "A message comes in" webhook: forwards the text (one-way, no reply).
//   POST /status     The number's call-status callback (optional): call-ended job, which detects
//                    a hang-up during the greeting.
// Jobs run in the queue consumer below (src/jobs.ts), with retries.

import { isValidTwilioRequest } from "./twilio";
import { handleQueue, notifyGiveUp, runJob, type Job } from "./jobs";
import { log } from "./log";
import { localTime, parseSchedule, pickRule } from "./schedule";
import { GREETING_FILES } from "./greetings.generated";
import { GREETING_SCHEDULE, TIMEZONE } from "./greeting-schedule";

const DEFAULT_MAX_LENGTH = 180;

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
    ` recordingStatusCallbackEvent="completed absent"/>` +
    `<Hangup/>`
  );
}

/** Job for a recordingStatusCallback, or undefined to ignore it. */
export function recordingJob(params: Record<string, string>, url: URL): Job | undefined {
  const { RecordingSid: recordingSid, RecordingUrl: recordingUrl, RecordingStatus: status, CallSid: callSid } = params;
  const from = url.searchParams.get("from") ?? "unknown";
  if (status === "completed" && recordingSid && recordingUrl) {
    return { kind: "voicemail", recordingSid, recordingUrl, callSid, from, durationSec: params.RecordingDuration ?? "?" };
  }
  // Silent or empty after the beep. Twilio cannot delete absent recordings, so nothing to clean up.
  if (status === "absent") return { kind: "missed", reason: "no-message", callSid, recordingSid, from };
  return undefined;
}

/** Job for an inbound SMS/MMS ("A message comes in"), or undefined to ignore it. */
export function smsJob(params: Record<string, string>): Job | undefined {
  if (!params.MessageSid) return undefined;
  const count = Math.min(Number.parseInt(params.NumMedia ?? "0", 10) || 0, 10);
  const media = [];
  for (let i = 0; i < count; i++) {
    const url = params[`MediaUrl${i}`];
    if (url) media.push({ url, contentType: params[`MediaContentType${i}`] ?? "application/octet-stream" });
  }
  return { kind: "sms", messageSid: params.MessageSid, from: params.From ?? "unknown", body: params.Body ?? "", media };
}

/** Job for the number's call-status callback, or undefined to ignore it. */
export function statusJob(params: Record<string, string>): Job | undefined {
  if (params.CallStatus !== "completed" || !params.CallSid) return undefined;
  return { kind: "call-ended", callSid: params.CallSid, from: params.From ?? "unknown" };
}

/**
 * Queue the job. If the queue is unavailable, run it once inline (no retries) so a working
 * Telegram path still delivers; the Twilio recording is kept if that also fails.
 */
async function enqueue(env: Env, ctx: ExecutionContext, job: Job): Promise<void> {
  try {
    await env.VOICEMAIL_QUEUE.send(job);
    log("info", "job queued", { kind: job.kind, callSid: job.callSid });
  } catch (err) {
    log("error", "queue send failed; running job inline once", { kind: job.kind, callSid: job.callSid, error: String(err) });
    ctx.waitUntil(
      runJob(env, job, Number.POSITIVE_INFINITY).catch(async (e) => {
        log("error", "inline job failed", { kind: job.kind, callSid: job.callSid, error: String(e) });
        await notifyGiveUp(env, job, "the retry queue was unavailable and one direct attempt failed");
      }),
    );
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const routes = ["/voice", "/done", "/recording", "/status", "/sms"];
    if (request.method !== "POST" || !routes.includes(url.pathname)) {
      return new Response("Not found", { status: 404 });
    }

    const params: Record<string, string> = {};
    try {
      for (const [key, value] of await request.formData()) {
        if (typeof value === "string") params[key] = value;
      }
    } catch {
      // Not a form body (Twilio always sends one): reject instead of throwing a 500.
      return new Response("Bad request", { status: 400 });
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
      case "/sms": {
        const job = smsJob(params);
        if (job) await enqueue(env, ctx, job);
        else log("warn", "sms webhook without MessageSid ignored");
        // Empty TwiML: one-way, never reply to the sender.
        return twiml("");
      }
      default: {
        const job = url.pathname === "/status" ? statusJob(params) : recordingJob(params, url);
        if (job) await enqueue(env, ctx, job);
        else log("info", "callback ignored", { path: url.pathname, callSid: params.CallSid, status: params.RecordingStatus ?? params.CallStatus });
        return new Response(null, { status: 204 });
      }
    }
  },

  async queue(batch, env): Promise<void> {
    await handleQueue(batch, env);
  },
} satisfies ExportedHandler<Env, Job>;
