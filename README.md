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

- `TIMEZONE`, `GREETING_SCHEDULE`: time-of-day greeting slots (see below).
- `GREETING`: last-resort spoken greeting when no audio is available; empty = beep immediately.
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

Every slot has an `id`, and its greetings live in **`public/greetings/<id>/`**. Drop any number of
`.mp3`/`.wav` files in a slot's folder; **one is picked at random on each call**. Then `bun run deploy`
(the build step re-scans the folders automatically).

`GREETING_SCHEDULE` (in `wrangler.jsonc`) is an **ordered** list evaluated in `TIMEZONE`
(`America/New_York`). The **first match wins**, so overrides go at the top.

| Slot id | When | Folder |
|---------|------|--------|
| `weekend` | Sat-Sun, all hours | `public/greetings/weekend/` |
| `tue-thu-unavailable` | Tue + Thu 15:00-19:00 | `public/greetings/tue-thu-unavailable/` |
| `weekday-early` | Mon-Fri 05:00-09:00 | `public/greetings/weekday-early/` |
| `day` | every day 09:00-21:00 | `public/greetings/day/` |
| `night` | every day 21:00-05:00 | `public/greetings/night/` |
| `default` (reserved) | fallback | `public/greetings/default/` |

`days` match the local calendar day at call time, so Sat 01:00 is `weekend` and Mon 01:00 is `night`.

**Fallback (never breaks a call):** slot folder empty -> the slot's `say` text -> a random file from
`public/greetings/default/` -> `GREETING` spoken -> plain beep. `bun run greetings` shows how many files
each slot has; `npx wrangler tail` logs which slot and file each call used.

Slot fields (only `id` is required):
- `id`: lowercase slug (`a-z`, `0-9`, `-`), unique; names the folder. `default` is reserved.
- `days`: `["mon", ..., "sun"]`
- `from` / `to`: daily `"HH:MM"` window (`to` exclusive; `from` > `to` wraps past midnight)
- `start` / `end`: `"YYYY-MM-DD"` or `"YYYY-MM-DDTHH:MM"` local; a date-only `end` includes that whole day
- `say`: text spoken with `GREETING_VOICE` when the slot has no audio
- `audio`: optional extra paths/URLs added to the slot's random pool (e.g. a file hosted elsewhere)

Running the build (`bun run greetings`, or any dev/deploy/test) creates an empty folder for every slot
id and warns about folders that match no slot (typos). Twilio caches audio by URL, so give a changed
recording a new filename.

### Overrides (add at the top of the list, then `bun run deploy`)

```jsonc
// Holiday: Dec 24 17:00 through end of Dec 25. Put recordings in public/greetings/christmas/
{ "id": "christmas", "start": "2026-12-24T17:00", "end": "2026-12-25" },
// Emergency: spoken text, no recording needed; expires on its own at "end"
{ "id": "emergency", "start": "2026-12-22T10:00", "end": "2026-12-22T18:00",
  "say": "Dave is handling an emergency today. Please leave a message." },
```

Expired overrides do nothing; delete them (and their folder) whenever convenient.
