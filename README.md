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

## Greeting schedule

`GREETING_SCHEDULE` (in `wrangler.jsonc`) is an **ordered** list of rules evaluated in `TIMEZONE`
(`America/New_York`). The **first match wins**, so specific rules and overrides go at the top.

| Rule | When | File (in `public/`) |
|------|------|------|
| `weekend` | Sat-Sun, all hours | `greeting-weekend.mp3` |
| `tue-thu-unavailable` | Tue + Thu 15:00-19:00 | `greeting-unavailable.mp3` |
| `weekday-early` | Mon-Fri 05:00-09:00 | `greeting-early.mp3` |
| `day` | every day 09:00-21:00 | `greeting-day.mp3` |
| `night` | every day 21:00-05:00 | `greeting-night.mp3` |

`days` match the local calendar day at call time, so Sat 01:00 is `weekend` and Mon 01:00 is `night`.

Rule fields (all optional except `name` and one of `audio`/`say`):
- `days`: `["mon", ..., "sun"]`
- `from` / `to`: daily `"HH:MM"` window (`to` exclusive; `from` > `to` wraps past midnight)
- `start` / `end`: `"YYYY-MM-DD"` or `"YYYY-MM-DDTHH:MM"` local; a date-only `end` includes that whole day
- `audio`: path on this Worker (e.g. `/greeting-day.mp3`) or a full URL
- `say`: text spoken with `GREETING_VOICE`; used if `audio` is absent or its file is missing

**Missing files are safe:** a rule whose audio file isn't deployed falls back to its `say`, then to
`GREETING_AUDIO` (`/greeting.mp3`), then to `GREETING`. Logs show `greeting audio not found`, and
`incoming call` logs which rule was used (`npx wrangler tail`).

### Overrides (add at the top of the list, then `bun run deploy`)

```jsonc
// Holiday: Dec 24 17:00 through end of Dec 25
{ "name": "christmas", "start": "2026-12-24T17:00", "end": "2026-12-25", "audio": "/greeting-holiday.mp3" },
// Emergency: spoken text, no recording needed; expires on its own at "end"
{ "name": "emergency", "start": "2026-12-22T10:00", "end": "2026-12-22T18:00",
  "say": "Dave is handling an emergency today. Please leave a message." },
```

Expired overrides do nothing; delete them whenever convenient. Twilio caches audio, so give a
replaced recording a new filename.
