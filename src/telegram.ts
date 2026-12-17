// Telegram Bot API delivery. Limits: caption 1024 chars, message 4096 chars.

const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;

async function call(env: Env, method: string, body: FormData): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    body,
  });
  const json = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
  // Never include the URL in errors: it contains the bot token.
  if (!res.ok || !json?.ok) {
    throw new Error(`Telegram ${method} failed: ${res.status} ${json?.description ?? ""}`.trim());
  }
}

export interface Voicemail {
  from: string;
  durationSec: string;
  transcript: string;
  audio: ArrayBuffer;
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
