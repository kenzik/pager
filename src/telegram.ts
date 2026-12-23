// Telegram Bot API delivery. Limits: caption 1024 chars, message 4096 chars.

import { PermanentError, RetryableError } from "./errors";

const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;

async function call(env: Env, method: string, body: FormData): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    body,
  });
  const json = (await res.json().catch(() => null)) as {
    ok?: boolean;
    description?: string;
    parameters?: { retry_after?: number };
  } | null;
  // Never include the URL in errors: it contains the bot token.
  if (!res.ok || !json?.ok) {
    const message = `Telegram ${method} failed: ${res.status} ${json?.description ?? ""}`.trim();
    // Only "file too large" is hopeless. Other 4xx (rotated token, blocked bot, wrong chat id) are
    // usually config the user fixes, so keep retrying: the job ends in the DLQ, never silently dropped.
    if (res.status === 413) throw new PermanentError(message);
    throw new RetryableError(message, json?.parameters?.retry_after, res.status);
  }
}

export interface Voicemail {
  from: string;
  durationSec: string;
  transcript: string;
  audio: ArrayBuffer;
}

export type MissedReason = "no-message" | "hung-up-during-greeting" | "hung-up-during-greeting-unconfirmed";

const MISSED_TEXT: Record<MissedReason, string> = {
  "no-message": "hung up after the beep without leaving a message",
  "hung-up-during-greeting": "hung up during the greeting",
  "hung-up-during-greeting-unconfirmed": "may have hung up during the greeting (check was delayed; ignore if a voicemail arrived)",
};

/** Missed-call notice (no audio). Throws if Telegram fails. */
export async function sendMissedCall(env: Env, from: string, reason: MissedReason): Promise<void> {
  const msg = new FormData();
  msg.set("chat_id", env.TELEGRAM_CHAT_ID);
  msg.set("text", `Missed call from ${from}: ${MISSED_TEXT[reason]}.`);
  await call(env, "sendMessage", msg);
}

/** Plain text notice (e.g. delivery gave up). Throws if Telegram fails. */
export async function sendText(env: Env, text: string): Promise<void> {
  const msg = new FormData();
  msg.set("chat_id", env.TELEGRAM_CHAT_ID);
  msg.set("text", text.slice(0, MESSAGE_LIMIT));
  await call(env, "sendMessage", msg);
}

/** Sends the transcript + audio. Throws if any Telegram call fails. */
export async function sendVoicemail(env: Env, vm: Voicemail): Promise<void> {
  const header = `Voicemail from ${vm.from} (${vm.durationSec}s)`;
  const full = `${header}\n\n${vm.transcript}`;

  let caption = full;
  if (full.length > CAPTION_LIMIT) {
    const msg = new FormData();
    msg.set("chat_id", env.TELEGRAM_CHAT_ID);
    msg.set("text", full.slice(0, MESSAGE_LIMIT));
    await call(env, "sendMessage", msg);
    caption = header;
  }

  const audio = new FormData();
  audio.set("chat_id", env.TELEGRAM_CHAT_ID);
  audio.set("caption", caption);
  audio.set("title", header);
  audio.set("audio", new File([vm.audio], "voicemail.mp3", { type: "audio/mpeg" }));
  await call(env, "sendAudio", audio);
}

export interface Sms {
  from: string;
  body: string;
  files: { data: ArrayBuffer; contentType: string }[];
  /** Attachments that could not be fetched from Twilio (noted in the text). */
  missing: number;
}

const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "audio/amr": "amr",
  "text/vcard": "vcf",
  "text/x-vcard": "vcf",
};

function attachmentFile(file: Sms["files"][number], i: number): File {
  const type = file.contentType.split(";")[0].trim().toLowerCase();
  const ext = EXT[type] ?? type.split("/")[1]?.replace(/[^a-z0-9]/g, "") ?? "bin";
  return new File([file.data], `attachment-${i + 1}.${ext || "bin"}`, { type });
}

/**
 * Forwards an inbound text: the text (with sender) first, then each attachment. JPEG/PNG go as
 * photos, everything else as documents. With one attachment and a short text, a single message.
 * Throws if any Telegram call fails.
 */
export async function sendSms(env: Env, sms: Sms): Promise<void> {
  const notes = sms.missing ? `\n\n(${sms.missing} attachment${sms.missing > 1 ? "s" : ""} could not be fetched from Twilio)` : "";
  const text = `Text from ${sms.from}\n\n${sms.body.trim() || "(no text)"}${notes}`;

  const single = sms.files.length === 1 && text.length <= CAPTION_LIMIT;
  if (!single) await sendText(env, text);

  for (const [i, file] of sms.files.entries()) {
    const f = attachmentFile(file, i);
    const caption = single ? text : `Attachment ${i + 1}/${sms.files.length} from ${sms.from}`;
    const send = (method: "sendPhoto" | "sendDocument") => {
      const form = new FormData();
      form.set("chat_id", env.TELEGRAM_CHAT_ID);
      form.set("caption", caption);
      form.set(method === "sendPhoto" ? "photo" : "document", f);
      return call(env, method, form);
    };
    if (f.type !== "image/jpeg" && f.type !== "image/png") {
      await send("sendDocument");
      continue;
    }
    try {
      await send("sendPhoto");
    } catch (err) {
      // Telegram rejects some images as photos (size, dimensions, processing): send as a file.
      if (!(err instanceof RetryableError && err.status === 400)) throw err;
      await send("sendDocument");
    }
  }
}
