import { describe, expect, test } from "bun:test";
import { chooseGreeting, voiceTwiml } from "../src/index";
import { localTime, parseSchedule, pickRule, type Rule } from "../src/schedule";

// The real deployed schedule, so these tests break if wrangler.jsonc drifts from intent.
const config = Bun.JSONC.parse(await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text()) as {
  vars: { TIMEZONE: string; GREETING_SCHEDULE: unknown };
};
const TZ = config.vars.TIMEZONE;
const { rules: SCHEDULE, errors } = parseSchedule(config.vars.GREETING_SCHEDULE);

/** Rule name for an instant (UTC ISO string). */
const at = (iso: string, rules: Rule[] = SCHEDULE) => pickRule(rules, localTime(new Date(iso), TZ))?.name;

describe("deployed schedule (America/New_York)", () => {
  test("parses cleanly", () => {
    expect(TZ).toBe("America/New_York");
    expect(errors).toEqual([]);
    expect(SCHEDULE.length).toBe(5);
  });

  // Dec 2026 is EST (UTC-5). 2026-12-22 = Tuesday.
  test.each([
    ["2026-12-22T15:00:00Z", "Tue 10:00", "day"],
    ["2026-12-22T20:00:00Z", "Tue 15:00", "tue-thu-unavailable"],
    ["2026-12-22T23:59:00Z", "Tue 18:59", "tue-thu-unavailable"],
    ["2026-12-23T00:00:00Z", "Tue 19:00", "day"],
    ["2026-12-23T21:00:00Z", "Wed 16:00", "day"],
    ["2026-12-24T21:00:00Z", "Thu 16:00", "tue-thu-unavailable"],
    ["2026-12-22T10:00:00Z", "Tue 05:00", "weekday-early"],
    ["2026-12-22T13:59:00Z", "Tue 08:59", "weekday-early"],
    ["2026-12-22T14:00:00Z", "Tue 09:00", "day"],
    ["2026-12-22T09:59:00Z", "Tue 04:59", "night"],
    ["2026-12-23T02:00:00Z", "Tue 21:00", "night"],
    ["2026-12-26T04:00:00Z", "Fri 23:00", "night"],
    ["2026-12-26T06:00:00Z", "Sat 01:00", "weekend"],
    ["2026-12-26T11:00:00Z", "Sat 06:00", "weekend"],
    ["2026-12-28T03:00:00Z", "Sun 22:00", "weekend"],
    ["2026-12-28T07:00:00Z", "Mon 02:00", "night"],
    ["2026-12-28T11:00:00Z", "Mon 06:00", "weekday-early"],
  ])("%s (%s ET) -> %s", (iso, _label, expected) => {
    expect(at(iso)).toBe(expected);
  });

  test("daylight saving: Thu 15:30 EDT (UTC-4) is still the Tue/Thu slot", () => {
    expect(at("2026-07-16T19:30:00Z")).toBe("tue-thu-unavailable");
    expect(at("2026-07-16T18:30:00Z")).toBe("day"); // 14:30 EDT
  });

  test("no gaps: every 15 minutes of a week matches a rule", () => {
    const start = Date.parse("2026-12-21T05:00:00Z"); // Mon 00:00 EST
    for (let t = start; t < start + 7 * 24 * 3600_000; t += 15 * 60_000) {
      expect(at(new Date(t).toISOString())).toBeDefined();
    }
  });
});

describe("overrides (first match wins)", () => {
  const holiday: Rule = { name: "christmas", start: "2026-12-24T17:00", end: "2026-12-25", audio: "/greeting-holiday.mp3" };
  const emergency: Rule = { name: "emergency", start: "2026-12-22T10:00", end: "2026-12-22T18:00", say: "Urgent." };
  const rules = [emergency, holiday, ...SCHEDULE];

  test("holiday: from Dec 24 17:00 through end of Dec 25 (date-only end is inclusive)", () => {
    expect(at("2026-12-24T21:59:00Z", rules)).toBe("tue-thu-unavailable"); // Thu 16:59
    expect(at("2026-12-24T22:00:00Z", rules)).toBe("christmas"); // Thu 17:00
    expect(at("2026-12-26T04:59:00Z", rules)).toBe("christmas"); // Fri 23:59
    expect(at("2026-12-26T05:00:00Z", rules)).toBe("weekend"); // Sat 00:00
  });

  test("emergency window expires on its own (end exclusive)", () => {
    expect(at("2026-12-22T14:59:00Z", rules)).toBe("day"); // Tue 09:59
    expect(at("2026-12-22T15:00:00Z", rules)).toBe("emergency"); // Tue 10:00
    expect(at("2026-12-22T22:59:00Z", rules)).toBe("emergency"); // Tue 17:59
    expect(at("2026-12-22T23:00:00Z", rules)).toBe("tue-thu-unavailable"); // Tue 18:00
  });
});

describe("parseSchedule validation", () => {
  test("bad rules are skipped with a reason; good ones kept", () => {
    const { rules, errors } = parseSchedule([
      { name: "ok", audio: "/a.mp3" },
      { name: "no-output", days: ["mon"] },
      { name: "bad-time", from: "9:00", to: "17:00", say: "x" },
      { name: "half-window", from: "09:00", say: "x" },
      { name: "bad-day", days: ["monday"], say: "x" },
      { name: "bad-date", start: "12/25/2026", say: "x" },
    ]);
    expect(rules.map((r) => r.name)).toEqual(["ok"]);
    expect(errors).toHaveLength(5);
  });
  test("empty / non-array", () => {
    expect(parseSchedule(undefined)).toEqual({ rules: [], errors: [] });
    expect(parseSchedule("nope").errors).toHaveLength(1);
  });
});

describe("chooseGreeting", () => {
  const reqUrl = new URL("https://pager.example.workers.dev/voice");
  const env = (existing: string[], vars: Record<string, unknown> = {}) =>
    ({
      TIMEZONE: TZ,
      GREETING_SCHEDULE: config.vars.GREETING_SCHEDULE,
      GREETING_AUDIO: "/greeting.mp3",
      GREETING: "Default text",
      ASSETS: {
        fetch: async (url: URL) => new Response(null, { status: existing.includes(new URL(url).pathname) ? 200 : 404 }),
      },
      ...vars,
    }) as unknown as Env;
  const tue16 = new Date("2026-12-22T21:00:00Z"); // Tue 16:00 ET -> tue-thu-unavailable

  test("uses the scheduled file when it exists", async () => {
    const g = await chooseGreeting(env(["/greeting.mp3", "/greeting-unavailable.mp3"]), reqUrl, tue16);
    expect(g).toEqual({ audio: "/greeting-unavailable.mp3", say: undefined, source: "tue-thu-unavailable" });
  });
  test("missing scheduled file falls back to default audio", async () => {
    const g = await chooseGreeting(env(["/greeting.mp3"]), reqUrl, tue16);
    expect(g?.source).toBe("default");
    expect(g?.audio).toBe("/greeting.mp3");
  });
  test("missing scheduled file with say text speaks it", async () => {
    const schedule = [{ name: "emergency", say: "Urgent.", audio: "/missing.mp3" }];
    const g = await chooseGreeting(env([], { GREETING_SCHEDULE: schedule }), reqUrl, tue16);
    expect(g).toEqual({ say: "Urgent.", source: "emergency" });
  });
  test("every file missing -> default spoken text", async () => {
    const g = await chooseGreeting(env([]), reqUrl, tue16);
    expect(g).toEqual({ say: "Default text", source: "default" });
  });
  test("invalid TIMEZONE -> default, no crash", async () => {
    const g = await chooseGreeting(env(["/greeting.mp3"], { TIMEZONE: "Mars/Olympus" }), reqUrl, tue16);
    expect(g?.source).toBe("default");
  });
  test("nothing configured -> no greeting", async () => {
    const g = await chooseGreeting(env([], { GREETING_SCHEDULE: [], GREETING_AUDIO: "", GREETING: "" }), reqUrl, tue16);
    expect(g).toBeUndefined();
  });
});

describe("voice TwiML", () => {
  const env = (vars: Record<string, string> = {}) =>
    ({ GREETING_VOICE: "", GREETING_PAUSE: "0", MAX_LENGTH: "180", ...vars }) as unknown as Env;
  const reqUrl = new URL("https://pager.example.workers.dev/voice");

  test("no greeting: beep immediately; max length; from/to carried in callback", () => {
    const out = voiceTwiml(env(), reqUrl, { From: "+15551234567", To: "+15557654321" }, undefined);
    expect(out.startsWith("<Record")).toBe(true);
    expect(out).toContain('maxLength="180"');
    expect(out).toContain('action="https://pager.example.workers.dev/done"');
    expect(out).toContain("recording?from=%2B15551234567&amp;to=%2B15557654321");
    expect(out.endsWith("<Hangup/>")).toBe(true);
  });
  test("pause then audio", () => {
    const out = voiceTwiml(env({ GREETING_PAUSE: "2" }), reqUrl, {}, { audio: "/greeting-day.mp3", source: "day" });
    expect(out.startsWith('<Pause length="2"/><Play>https://pager.example.workers.dev/greeting-day.mp3</Play><Record')).toBe(true);
  });
  test("spoken text is escaped and uses the configured voice; bad MAX_LENGTH falls back", () => {
    const out = voiceTwiml(env({ GREETING_VOICE: "Google.en-GB-Chirp3-HD-Aoede", MAX_LENGTH: "abc" }), reqUrl, {}, {
      say: "Leave a msg <now> & go",
      source: "default",
    });
    expect(out.startsWith('<Say voice="Google.en-GB-Chirp3-HD-Aoede">Leave a msg &lt;now&gt; &amp; go</Say>')).toBe(true);
    expect(out).toContain('maxLength="180"');
  });
});
