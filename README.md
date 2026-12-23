# pager

Call the Twilio number → leave a voicemail → transcript (Workers AI Whisper) + MP3 arrive in a Telegram DM.
Text the number → the text (and any MMS attachments) is forwarded to the same DM. One-way: there is never a reply.
The Twilio recording is deleted only after Telegram delivery succeeds.

Routes (all signed by Twilio):
- `POST /voice`: TwiML with an optional pause, the greeting, and `<Record>`.
- `POST /done`: the Record action, which hangs up.
- `POST /recording`: the recording status callback. `completed` queues a **voicemail** job: fetch the MP3
  with the restricted API key -> Whisper -> Telegram `sendAudio` (plus `sendMessage` if the transcript
  exceeds the 1024-char caption) -> delete. `absent` (hung up after the beep without speaking) queues a
  **missed-call** notice.
- `POST /sms`: the number's "A message comes in" webhook. It returns empty TwiML, so the sender gets no reply,
  and queues an **sms** job. The job fetches the attachments (Basic auth), forwards the text and attachments to
  Telegram (JPEG/PNG as photos, anything else as files), then deletes the message from Twilio.
  - **If attachments can't be fetched,** for example because the key lacks permission, the text is still
    forwarded with a note, and the message is kept in Twilio.
  - **Keywords:** Twilio answers STOP and HELP texts itself, and they may not reach the webhook.
- `POST /status` (optional): the number's call-status callback. When a call ends with no recording, the
  caller hung up during the greeting, and a missed-call notice is sent.

Jobs run on the Cloudflare Queue `pager-voicemail` (`src/jobs.ts`):
- **Temporary failures** (network errors, 5xx, 429, Whisper) retry after 30 s, 2 m, 10 m, 30 m, 1 h, then 2 h.
- **Whisper:** once the job has been tried 3 times (for any reason), a Whisper failure delivers the audio without a transcript.
- **Permanent failures** (Twilio 4xx, Telegram 413) send a "could not deliver" notice and stop. Other Telegram
  4xx (for example a rotated token) keep retrying, so fixing the config in time still delivers.
- **When retries run out,** the dead-letter queue `pager-voicemail-dlq` sends that same notice.
- **The recording is kept in Twilio in every failure case.** Delivery is at-least-once, so a rare
  duplicate Telegram message is possible.

## Setup

1. Telegram: create a bot with @BotFather, message it once, then get your `chat_id` from
   `https://api.telegram.org/bot<TOKEN>/getUpdates`.
2. Twilio credentials:
   - Account SID + primary Auth Token: Console -> Account Info. The Auth Token is used **only** to validate
     webhook signatures (Twilio signs with it; an API key cannot).
   - Restricted API key (Account -> API keys & tokens) with `/twilio/voice/recordings/read` and
     `/twilio/voice/recordings/delete`. Used for all REST calls. For the optional `/status` route, also
     `/twilio/voice/calls.recordings/list`. For texts: `/twilio/messaging/messages.media/read` (attachments) and
     `/twilio/messaging/messages/delete` (delete after forwarding; without it, texts stay in Twilio and a
     `message delete failed` line is logged).
3. Secrets (deployed): `npx wrangler secret put <NAME>` for each of
   `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`,
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
   Local: `cp .dev.vars.example .dev.vars` and fill in.
4. Queues (one-time): `npx wrangler queues create pager-voicemail` and
   `npx wrangler queues create pager-voicemail-dlq`.
5. Deploy: merge a PR to `main` (CI deploys; see Deploys). First-time or manual: `bun run deploy`.
6. Twilio console → the number → Voice → "A call comes in": Webhook, `https://pager.<subdomain>.workers.dev/voice`, HTTP POST.
7. Texts: on the same page, under Messaging, set "A message comes in" to Webhook
   `https://pager.<subdomain>.workers.dev/sms` (HTTP POST). The number receives texts without A2P 10DLC
   registration, which is only needed for sending.
8. Optional, to get a notice when someone hangs up during the greeting: on the same page set
   "Call status changes" to `https://pager.<subdomain>.workers.dev/status` (HTTP POST). This needs the
   key permission from step 2.

## Config (`wrangler.jsonc` vars)

- `GREETING`: last-resort spoken greeting when no audio is available; empty = beep immediately.
- `GREETING_VOICE`: TwiML `<Say>` voice (default `Google.en-GB-Chirp3-HD-Aoede`, British female); empty = Twilio basic voice.
- `GREETING_PAUSE`: seconds of silence before the greeting (default 2; 0 = none).
- `MAX_LENGTH`: max voicemail seconds (default 180).

## Develop

- `bun run test`: greetings build + tests (schedule, TwiML, signature checked against the official twilio lib).
  Use `bun run test`, not plain `bun test`: the generated greetings list must exist first.
- `bun run typecheck`
- `bun run dev` (needs `wrangler login` for the remote AI binding; `npx wrangler dev --local` skips it),
  then `bun scripts/twilio-post.ts /voice From=+15551234567` sends a correctly signed request.
- Logs: `npx wrangler tail` (structured JSON).

## Deploys

- CI (`.github/workflows/deploy.yml`) tests and deploys on every merge to `main`. It can also be re-run
  manually for `main` (Actions → "Test & deploy (main)" → Run workflow). Feature branches and PRs run nothing.
- `main` is protected: no direct pushes, force pushes or deletion (admins included). All changes go through a PR.
- Required GitHub repo secrets (set interactively so the value isn't in shell history):
  ```sh
  gh secret set CLOUDFLARE_API_TOKEN -R kenzik/pager
  gh secret set CLOUDFLARE_ACCOUNT_ID -R kenzik/pager
  ```
  Keep the Cloudflare API token as narrow as possible. The Worker is served on `workers.dev` only, so it
  needs **no zone permissions**:
  - Preferred: an **account API token** (Account settings → Access management → Account API tokens) scoped
    to **Specified Workers → `pager`** with the **Editor** access level.
  - If that option isn't offered: a user token with a single **Account** policy (your account) granting
    **Developer Platform → Workers Scripts: Edit**, with no zone policy. (This covers every Worker in the account.)
  - Either way, also grant **Account → Queues: Edit**. Deploys register the queue consumers, and without
    this permission a deploy fails partway through.
  - Don't use the "Edit Cloudflare Workers" template: it adds zone and other account permissions this
    Worker doesn't need.
  - Set an expiry. Client IP filtering isn't practical with GitHub-hosted runners.
  - Check it before saving: `read -s CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID=<id>`
    then `npx wrangler versions upload` (uploads a version without making it live). If a deploy fails on
    permissions, add only the permission the error names.

  Worker runtime secrets (Twilio/Telegram) stay on Cloudflare; CI never touches them.
- Manual `bun run deploy` still works locally.

## Greeting schedule

Every slot has an `id`, and its greetings live in **`public/greetings/<id>/`**. Drop any number of
`.mp3`/`.wav` files in a slot's folder; **one is picked at random on each call**. Then ship it with a PR
merged to `main` (see Deploys); the build step re-scans the folders automatically.

The schedule lives in **`src/greeting-schedule.ts`**: a typed `GREETING_SCHEDULE` constant plus `TIMEZONE`
(`America/New_York`). It is an **ordered** list; the **first match wins**, so overrides go at the top.
Typos in field names or days fail the type check; bad times or dates fail the tests.
Every deploy (CI on merge, or local `bun run deploy`) runs both first, so a broken schedule never ships.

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

Slot fields and override examples are documented at the top of `src/greeting-schedule.ts`.

Running the build (`bun run greetings`, or any dev/deploy/test) creates an empty folder for every slot
id and warns about folders that match no slot (typos). Twilio caches audio by URL, so give a changed
recording a new filename.

### Overrides (add at the top of `GREETING_SCHEDULE`, then PR + merge to `main`)

```ts
{ id: "christmas", start: "2026-12-24T17:00", end: "2026-12-25" }, // public/greetings/christmas/
{ id: "emergency", start: "2026-12-22T10:00", end: "2026-12-22T18:00",
  say: "Dave is handling an emergency today. Please leave a message." }, // no recording needed
```

Expired overrides do nothing; delete them (and their folder) whenever convenient.

## Session handoff

`/end-and-hand-off` (`.claude/skills/end-and-hand-off/`) writes a git-ignored `HANDOFF.md`: the current
state plus a log of each session's id, date and summary. Any stale docs go through a PR.

## License

MIT. See [LICENSE](LICENSE).
