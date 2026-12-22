// Time-of-day greeting schedule.
//
// Matching logic for the greeting schedule (the schedule itself lives in greeting-schedule.ts).
// The schedule is an ordered list of rules; the FIRST rule that matches the current local
// time (TIMEZONE) wins. Put overrides (emergency, holiday) at the top. A rule may combine:
//   start / end : local date-time window, "YYYY-MM-DDTHH:MM" or "YYYY-MM-DD" (end date is inclusive)
//   days        : ["mon".."sun"], matched against the current local calendar day
//   from / to   : daily "HH:MM" window, to exclusive; from > to wraps past midnight; omitted = all day
// Each rule has an `id` (slug) naming its folder: public/greetings/<id>/*.mp3|*.wav, one picked at
// random per call. Optional `audio` adds explicit paths/URLs to that pool; optional `say` is spoken
// when the pool is empty.

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Day = (typeof DAYS)[number];

export interface Rule {
  id: string;
  audio?: string[];
  say?: string;
  days?: Day[];
  from?: string;
  to?: string;
  start?: string;
  end?: string;
}

export interface LocalTime {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM
  day: Day;
}

const ID = /^[a-z0-9][a-z0-9-]*$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;

export function localTime(now: Date, timeZone: string): LocalTime {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    day: parts.weekday.toLowerCase().slice(0, 3) as Day,
  };
}

/** Validates the raw config; returns usable rules plus human-readable problems (rule skipped). */
export function parseSchedule(raw: unknown): { rules: Rule[]; errors: string[] } {
  const rules: Rule[] = [];
  const errors: string[] = [];
  if (raw === undefined || raw === null || raw === "") return { rules, errors };
  if (!Array.isArray(raw)) return { rules, errors: ["schedule must be an array"] };

  const seen = new Set<string>();
  raw.forEach((r: Record<string, unknown>, i) => {
    const id = typeof r?.id === "string" ? r.id : `#${i}`;
    const problems: string[] = [];
    if (!ID.test(id)) problems.push("id must be a lowercase slug (a-z, 0-9, -)");
    else if (id === "default") problems.push("id \"default\" is reserved");
    else if (seen.has(id)) problems.push("duplicate id");
    seen.add(id);
    const str = (k: string) => (r[k] === undefined ? undefined : typeof r[k] === "string" ? (r[k] as string) : (problems.push(`${k} must be a string`), undefined));
    const rule: Rule = { id, say: str("say"), from: str("from"), to: str("to"), start: str("start"), end: str("end") };

    if (r.audio !== undefined) {
      const list = typeof r.audio === "string" ? [r.audio] : r.audio;
      if (Array.isArray(list) && list.every((a) => typeof a === "string" && a.length > 0)) rule.audio = list as string[];
      else problems.push("audio must be a path/URL or a list of them");
    }
    for (const k of ["from", "to"] as const) if (rule[k] && !HHMM.test(rule[k])) problems.push(`${k} must be HH:MM`);
    if (!rule.from !== !rule.to) problems.push("from and to go together");
    for (const k of ["start", "end"] as const) {
      if (rule[k] && !DATE.test(rule[k]) && !DATETIME.test(rule[k])) problems.push(`${k} must be YYYY-MM-DD or YYYY-MM-DDTHH:MM`);
    }
    if (r.days !== undefined) {
      if (!Array.isArray(r.days) || r.days.length === 0 || !r.days.every((d) => DAYS.includes(d))) {
        problems.push(`days must be a non-empty list of ${DAYS.join("/")}`);
      } else rule.days = r.days as Day[];
    }

    if (problems.length) errors.push(`rule ${id}: ${problems.join("; ")}`);
    else rules.push(rule);
  });
  return { rules, errors };
}

export function matches(rule: Rule, now: LocalTime): boolean {
  const stamp = `${now.date}T${now.time}`;
  if (rule.start && stamp < (DATE.test(rule.start) ? `${rule.start}T00:00` : rule.start)) return false;
  if (rule.end && (DATE.test(rule.end) ? now.date > rule.end : stamp >= rule.end)) return false;
  if (rule.days && !rule.days.includes(now.day)) return false;
  if (rule.from && rule.to && rule.from !== rule.to) {
    const inWindow =
      rule.from < rule.to ? now.time >= rule.from && now.time < rule.to : now.time >= rule.from || now.time < rule.to;
    if (!inWindow) return false;
  }
  return true;
}

export function pickRule(rules: Rule[], now: LocalTime): Rule | undefined {
  return rules.find((r) => matches(r, now));
}
