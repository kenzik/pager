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
    throw new RetryableError(message, json?.parameters?.retry_after);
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
