# pager

Call the Twilio number → leave a voicemail → transcript (Workers AI Whisper) + MP3 arrive in a Telegram DM.
The Twilio recording is deleted only after Telegram delivery succeeds.

## Setup

1. Telegram: create a bot with @BotFather, message it once, then get your `chat_id` from
   `https://api.telegram.org/bot<TOKEN>/getUpdates`.
2. Twilio credentials:
   - Account SID + primary Auth Token: Console -> Account Info. The Auth Token is used **only** to validate
     webhook signatures (Twilio signs with it; an API key cannot).
   - Restricted API key (Account -> API keys & tokens) with `/twilio/voice/recordings/read` and
     `/twilio/voice/recordings/delete`. Used for all REST calls.
3. Secrets (deployed): `npx wrangler secret put <NAME>` for each of
   `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`,
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
   Local: `cp .dev.vars.example .dev.vars` and fill in.
4. Deploy: `bun run deploy`.
5. Twilio console → the number → Voice → "A call comes in": Webhook, `https://pager.<subdomain>.workers.dev/voice`, HTTP POST.

## Config (`wrangler.jsonc` vars)

- `GREETING_AUDIO`: audio file played as the greeting (default `/greeting.mp3`, served from `public/`; a full URL also works).
  Takes precedence over `GREETING`; empty = use the spoken greeting. Rename the file when replacing it: Twilio caches audio.
- `GREETING`: spoken before the beep; empty = beep immediately.
- `GREETING_VOICE`: TwiML `<Say>` voice (default `Google.en-GB-Chirp3-HD-Aoede`, British female); empty = Twilio basic voice.
- `GREETING_PAUSE`: seconds of silence before the greeting (default 2; 0 = none).
- `MAX_LENGTH`: max voicemail seconds (default 180).

## Develop

- `bun test`: signature (checked against the official twilio lib) + TwiML tests.
- `bun run typecheck`
- `bun run dev` (needs `wrangler login` for the remote AI binding; `npx wrangler dev --local` skips it),
  then `bun scripts/twilio-post.ts /voice From=+15551234567` sends a correctly signed request.
- Logs: `npx wrangler tail` (structured JSON).
