// ─────────────────────────────────────────────────────────────────────────────
// Greeting schedule: edit this file on a branch, then PR + merge to main (the merge deploys).
// ─────────────────────────────────────────────────────────────────────────────
//
// Slots are checked top to bottom; the FIRST match wins. Put overrides (holiday, emergency) at the TOP.
// Each slot's recordings live in public/greetings/<id>/ (*.mp3 / *.wav); one is picked at random per call.
// Empty folder -> the slot's `say` text -> public/greetings/default/ -> GREETING (wrangler.jsonc) -> beep.
//
// Slot fields (only `id` is required):
//   id          lowercase slug (a-z, 0-9, -), unique; names the folder. "default" is reserved.
//   days        ["mon", ..., "sun"], matched against the local calendar day at call time
//   from / to   daily "HH:MM" window, `to` exclusive; from > to wraps past midnight
//   start / end "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" local; a date-only `end` includes that whole day
//   say         text spoken (GREETING_VOICE) when the slot has no recordings
//   audio       extra paths/URLs added to the slot's random pool (e.g. a file hosted elsewhere)
//
// Override examples:
//   { id: "christmas", start: "2026-12-24T17:00", end: "2026-12-25" },   // recordings in public/greetings/christmas/
//   { id: "emergency", start: "2026-12-22T10:00", end: "2026-12-22T18:00",
//     say: "Dave is handling an emergency today. Please leave a message." },

import type { Rule } from "./schedule";

/** IANA time zone the schedule's days and times are evaluated in. */
export const TIMEZONE = "America/New_York";

export const GREETING_SCHEDULE: Rule[] = [
  // ── Overrides go here ──

  // ── Regular week ──
  { id: "weekend", days: ["sat", "sun"] },
  { id: "tue-thu-unavailable", days: ["tue", "thu"], from: "15:00", to: "19:00" },
  { id: "weekday-early", days: ["mon", "tue", "wed", "thu", "fri"], from: "05:00", to: "09:00" },
  { id: "day", from: "09:00", to: "21:00" },
  { id: "night", from: "21:00", to: "05:00" },
];
