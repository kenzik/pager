// Queue jobs: everything slow or failure-prone after a call runs here, with retries.
//
//   voicemail   recording completed -> fetch MP3 -> Whisper -> Telegram -> delete recording
//   missed      recording absent (hung up after the beep, nothing said) -> Telegram notice
//   call-ended  number's call-status callback -> no recording on the call = hung up during the greeting
//   sms         inbound text (one-way) -> Telegram
//
// Queue pager-voicemail retries with BACKOFF (wrangler.jsonc max_retries), then moves the job to
// pager-voicemail-dlq, whose consumer sends a "could not deliver" notice. Delivery is at-least-once,
// so jobs are written to be safe to repeat (a duplicate voicemail is possible, a lost one is not).

import { Buffer } from "node:buffer";
import { PermanentError, RecordingGoneError, RetryableError } from "./errors";
import { log } from "./log";
import { sendMissedCall, sendSms, sendText, sendVoicemail, type MissedReason } from "./telegram";
import { countCallRecordings, deleteMessage, deleteRecording, fetchMedia, fetchRecordingMp3 } from "./twilio";

export type Job =
  | {
      kind: "voicemail";
      recordingSid: string;
      recordingUrl: string;
      callSid?: string;
      from: string;
      durationSec: string;
    }
  | { kind: "missed"; reason: MissedReason; callSid?: string; recordingSid?: string; from: string }
  | { kind: "call-ended"; callSid: string; from: string }
  | { kind: "sms"; messageSid: string; callSid?: undefined; from: string; body: string; media: SmsMedia[] };

export interface SmsMedia {
  url: string;
  contentType: string;
}

export const QUEUE = "pager-voicemail";
export const DEAD_LETTER_QUEUE = "pager-voicemail-dlq";

/** Delay before retry N (attempt N failed). Must cover wrangler.jsonc max_retries; last value repeats. */
export const BACKOFF_SEC = [30, 120, 600, 1800, 3600, 7200];
/**
 * From this attempt on, a Whisper failure delivers the audio without a transcript. Counts every
 * attempt of the job (not only Whisper failures): retries carry no state.
 */
export const WHISPER_ATTEMPTS = 3;
/** Recording 404 this many attempts -> assume a duplicate job already delivered and deleted it. */
export const GONE_ATTEMPTS = 3;
/** Upper bound for any retry delay, including Telegram retry_after (well under Queues' limit). */
const MAX_DELAY_SEC = 7_200;

const WHISPER = "@cf/openai/whisper-large-v3-turbo";
export const TRANSCRIPTION_FAILED = "(transcription failed)";

export interface Deps {
  fetchRecordingMp3: typeof fetchRecordingMp3;
  deleteRecording: typeof deleteRecording;
  countCallRecordings: typeof countCallRecordings;
  fetchMedia: typeof fetchMedia;
  deleteMessage: typeof deleteMessage;
  sendVoicemail: typeof sendVoicemail;
  sendMissedCall: typeof sendMissedCall;
  sendText: typeof sendText;
  sendSms: typeof sendSms;
  transcribe: (env: Env, audio: ArrayBuffer) => Promise<string>;
}

async function whisper(env: Env, audio: ArrayBuffer): Promise<string> {
  const result = await env.AI.run(WHISPER, { audio: Buffer.from(audio).toString("base64") });
  return result.text?.trim() || "(no speech detected)";
}

export const realDeps: Deps = {
  fetchRecordingMp3,
  deleteRecording,
  countCallRecordings,
  fetchMedia,
  deleteMessage,
  sendVoicemail,
  sendMissedCall,
  sendText,
  sendSms,
  transcribe: whisper,
};

function jobContext(job: Job): Record<string, unknown> {
  return {
    kind: job.kind,
    callSid: job.callSid,
    recordingSid: "recordingSid" in job ? job.recordingSid : undefined,
    messageSid: "messageSid" in job ? job.messageSid : undefined,
  };
}

/** Runs one job. Throws to request a retry; `attempt` starts at 1. */
export async function runJob(env: Env, job: Job, attempt: number, deps: Deps = realDeps): Promise<void> {
  const ctx = { ...jobContext(job), attempt };
  switch (job.kind) {
    case "missed":
      await deps.sendMissedCall(env, job.from, job.reason);
      log("info", "missed call notified", { ...ctx, reason: job.reason });
      return;

    case "call-ended": {
      // A recording exists from the moment <Record> starts; /recording handles those calls.
      const recordings = await deps.countCallRecordings(env, job.callSid);
      if (recordings > 0) {
        log("info", "call ended after the beep; recording callback handles it", { ...ctx, recordings });
        return;
      }
      // On a retry, the voicemail job may already have delivered and deleted the recording, so
      // 0 recordings is no longer proof. Only the first attempt states it as fact.
      const reason = attempt === 1 ? "hung-up-during-greeting" : "hung-up-during-greeting-unconfirmed";
      await deps.sendMissedCall(env, job.from, reason);
      log("info", "missed call notified", { ...ctx, reason });
      return;
    }

    case "voicemail": {
      const audio = await deps.fetchRecordingMp3(env, job.recordingUrl);
      let transcript: string;
      try {
        transcript = await deps.transcribe(env, audio);
      } catch (err) {
        if (attempt < WHISPER_ATTEMPTS) {
          throw new RetryableError(`transcription failed: ${String(err)}`);
        }
        log("error", "transcription failed; delivering without transcript", { ...ctx, error: String(err) });
        transcript = TRANSCRIPTION_FAILED;
      }
      await deps.sendVoicemail(env, { from: job.from, durationSec: job.durationSec, transcript, audio });
      log("info", "voicemail delivered", { ...ctx, bytes: audio.byteLength });

      // Delivered: a failed delete is logged, never retried (a retry would deliver it twice).
      try {
        await deps.deleteRecording(env, job.recordingSid);
        log("info", "recording deleted from Twilio", ctx);
      } catch (err) {
        log("error", "recording delete failed", { ...ctx, error: String(err) });
      }
      return;
    }

    case "sms": {
      // Fetch every attachment before sending anything, so a transient failure retries with
      // nothing delivered yet (no duplicate text). Permanent failures (e.g. missing key
      // permission) still forward the text, noting what is missing.
      const files = [];
      let missing = 0;
      for (const m of job.media) {
        try {
          files.push(await deps.fetchMedia(env, m.url, m.contentType));
        } catch (err) {
          if (!(err instanceof PermanentError)) throw err;
          missing++;
          log("error", "sms attachment not fetched", { ...ctx, contentType: m.contentType, error: String(err) });
        }
      }
      await deps.sendSms(env, { from: job.from, body: job.body, files, missing });
      log("info", "text forwarded", { ...ctx, media: files.length, missing, chars: job.body.length });

      // Delivered. Delete from Twilio like recordings; needs /twilio/messaging/messages/delete.
      // Skipped while attachments are missing, so they can still be retrieved. Never retried.
      if (missing) return;
      try {
        await deps.deleteMessage(env, job.messageSid);
        log("info", "message deleted from Twilio", ctx);
      } catch (err) {
        log("error", "message delete failed", { ...ctx, error: String(err) });
      }
      return;
    }

    default:
      throw new PermanentError(`unknown job kind: ${String((job as { kind?: unknown }).kind)}`);
  }
}

export function retryDelaySec(attempt: number, retryAfterSec?: number): number {
  const base = BACKOFF_SEC[Math.min(Math.max(attempt, 1) - 1, BACKOFF_SEC.length - 1)];
  return Math.min(Math.max(base, Math.ceil(retryAfterSec ?? 0)), MAX_DELAY_SEC);
}

function giveUpText(job: Job, why: string): string {
  switch (job.kind) {
    case "voicemail":
      return (
        `Voicemail from ${job.from} (${job.durationSec}s) could not be delivered: ${why}. ` +
        `It is kept in Twilio as ${job.recordingSid}.`
      );
    case "missed":
      return `Missed call from ${job.from} (notice delayed: ${why}).`;
    case "call-ended":
      return `Call from ${job.from} ended; could not check for a voicemail: ${why}.`;
    case "sms":
      return `Text from ${job.from} could not be forwarded (${why}):\n\n${job.body}`;
    default:
      return `A pager job failed: ${why}.`;
  }
}

/** Best-effort notice that a job was dropped. Never throws. */
export async function notifyGiveUp(env: Env, job: Job, why: string, deps: Deps = realDeps): Promise<void> {
  try {
    await deps.sendText(env, giveUpText(job, why));
  } catch (err) {
    log("error", "give-up notice failed", { ...jobContext(job), error: String(err) });
  }
}

/** Main queue: run, then ack / retry with backoff / ack permanent failures. */
async function handleMessage(env: Env, msg: Message<Job>, deps: Deps): Promise<void> {
  const job = msg.body;
  const ctx = { ...jobContext(job), attempt: msg.attempts, messageId: msg.id };
  try {
    await runJob(env, job, msg.attempts, deps);
    msg.ack();
  } catch (err) {
    if (err instanceof RecordingGoneError && msg.attempts >= GONE_ATTEMPTS) {
      // Almost always a duplicate job whose twin already delivered and deleted the recording.
      log("warn", "recording gone; assuming already delivered", { ...ctx, error: String(err) });
      if (job.kind === "voicemail") {
        await notifyGiveUp(
          env,
          job,
          "the recording is no longer in Twilio (most likely it was already delivered above)",
          deps,
        );
      }
      msg.ack();
      return;
    }
    if (err instanceof PermanentError) {
      log("error", "job failed permanently; not retrying", { ...ctx, error: String(err) });
      await notifyGiveUp(env, job, err.message, deps);
      msg.ack();
      return;
    }
    const delaySeconds = retryDelaySec(msg.attempts, err instanceof RetryableError ? err.retryAfterSec : undefined);
    log("warn", "job failed; will retry", { ...ctx, delaySeconds, error: String(err) });
    msg.retry({ delaySeconds });
  }
}

/** Dead-letter queue: retries ran out. Tell the user; Twilio still has the recording. */
async function handleDeadLetter(env: Env, msg: Message<Job>, deps: Deps): Promise<void> {
  const job = msg.body;
  log("error", "job retries exhausted", { ...jobContext(job), messageId: msg.id });
  try {
    await deps.sendText(env, giveUpText(job, "retries exhausted"));
    msg.ack();
  } catch (err) {
    log("error", "give-up notice failed; will retry", { ...jobContext(job), error: String(err) });
    msg.retry({ delaySeconds: retryDelaySec(msg.attempts) });
  }
}

export async function handleQueue(batch: MessageBatch<Job>, env: Env, deps: Deps = realDeps): Promise<void> {
  const handler = batch.queue === DEAD_LETTER_QUEUE ? handleDeadLetter : handleMessage;
  for (const msg of batch.messages) await handler(env, msg, deps);
}
