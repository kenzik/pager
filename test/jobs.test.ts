import { describe, expect, mock, test } from "bun:test";
import {
  BACKOFF_SEC,
  DEAD_LETTER_QUEUE,
  GONE_ATTEMPTS,
  QUEUE,
  TRANSCRIPTION_FAILED,
  WHISPER_ATTEMPTS,
  handleQueue,
  retryDelaySec,
  runJob,
  type Deps,
  type Job,
} from "../src/jobs";
import { PermanentError, RecordingGoneError, RetryableError } from "../src/errors";
import { recordingJob, statusJob, voiceTwiml } from "../src/index";
import { sendText } from "../src/telegram";
import wrangler from "../wrangler.jsonc";

const env = { TELEGRAM_CHAT_ID: "1" } as unknown as Env;
const audio = new ArrayBuffer(8);

const voicemail: Job = {
  kind: "voicemail",
  recordingSid: "RE1",
  recordingUrl: "https://api.twilio.com/rec/RE1",
  callSid: "CA1",
  from: "+15551234567",
  durationSec: "7",
};

function fakeDeps(over: Partial<Deps> = {}) {
  return {
    fetchRecordingMp3: mock(async () => audio),
    deleteRecording: mock(async () => {}),
    countCallRecordings: mock(async () => 0),
    sendVoicemail: mock(async () => {}),
    sendMissedCall: mock(async () => {}),
    sendText: mock(async () => {}),
    transcribe: mock(async () => "hello"),
    ...over,
  } satisfies Deps;
}

function fakeMsg(body: Job, attempts = 1) {
  const calls = { ack: 0, retry: [] as { delaySeconds?: number }[] };
  const msg = {
    id: "m1",
    timestamp: new Date(),
    body,
    attempts,
    ack: () => void calls.ack++,
    retry: (o: { delaySeconds?: number } = {}) => void calls.retry.push(o),
  } as unknown as Message<Job>;
  return { msg, calls };
}

const batch = (queue: string, msg: Message<Job>) =>
  ({ queue, messages: [msg], ackAll() {}, retryAll() {} }) as unknown as MessageBatch<Job>;

describe("wrangler.jsonc queue config matches src/jobs.ts", () => {
  test("queue names, DLQ and backoff length", () => {
    const { producers, consumers } = wrangler.queues;
    expect(producers[0].queue).toBe(QUEUE);
    const main = consumers.find((c: { queue: string }) => c.queue === QUEUE);
    expect(main.dead_letter_queue).toBe(DEAD_LETTER_QUEUE);
    expect(consumers.some((c: { queue: string }) => c.queue === DEAD_LETTER_QUEUE)).toBe(true);
    expect(main.max_retries).toBeLessThanOrEqual(BACKOFF_SEC.length);
    expect(main.max_retries).toBeGreaterThanOrEqual(WHISPER_ATTEMPTS);
    // Whole retry span must fit the Free plan's 24 h message retention.
    const span = BACKOFF_SEC.slice(0, main.max_retries).reduce((a, b) => a + b, 0);
    expect(span).toBeLessThan(86_400);
  });
});

describe("callback -> job", () => {
  const url = new URL("https://pager.example/recording?from=%2B15551234567&to=%2B16614435763");

  test("completed recording -> voicemail job (metadata only)", () => {
    const job = recordingJob(
      { RecordingSid: "RE1", RecordingUrl: "https://api.twilio.com/rec/RE1", RecordingStatus: "completed", CallSid: "CA1", RecordingDuration: "7" },
      url,
    );
    expect(job).toEqual(voicemail);
  });
  test("absent recording -> missed (no message)", () => {
    expect(recordingJob({ RecordingSid: "RE2", RecordingStatus: "absent", CallSid: "CA2" }, url)).toEqual({
      kind: "missed",
      reason: "no-message",
      callSid: "CA2",
      recordingSid: "RE2",
      from: "+15551234567",
    });
  });
  test("other recording statuses are ignored", () => {
    expect(recordingJob({ RecordingSid: "RE3", RecordingStatus: "failed" }, url)).toBeUndefined();
    expect(recordingJob({ RecordingStatus: "completed" }, url)).toBeUndefined();
  });
  test("call status completed -> call-ended; others ignored", () => {
    expect(statusJob({ CallStatus: "completed", CallSid: "CA9", From: "+15550001111" })).toEqual({
      kind: "call-ended",
      callSid: "CA9",
      from: "+15550001111",
    });
    expect(statusJob({ CallStatus: "ringing", CallSid: "CA9" })).toBeUndefined();
  });
  test("TwiML subscribes to completed and absent", () => {
    const xml = voiceTwiml({ MAX_LENGTH: "180" } as Env, new URL("https://pager.example/voice"), { From: "+1555" }, undefined);
    expect(xml).toContain('recordingStatusCallbackEvent="completed absent"');
  });
});

describe("runJob", () => {
  test("voicemail: fetch -> transcribe -> deliver -> delete", async () => {
    const d = fakeDeps();
    await runJob(env, voicemail, 1, d);
    expect(d.sendVoicemail).toHaveBeenCalledWith(env, { from: "+15551234567", durationSec: "7", transcript: "hello", audio });
    expect(d.deleteRecording).toHaveBeenCalledWith(env, "RE1");
  });
  test("voicemail: delivery failure keeps the recording", async () => {
    const d = fakeDeps({ sendVoicemail: mock(async () => Promise.reject(new RetryableError("Telegram 502"))) });
    await expect(runJob(env, voicemail, 1, d)).rejects.toThrow("Telegram 502");
    expect(d.deleteRecording).not.toHaveBeenCalled();
  });
  test("voicemail: delete failure is not a job failure (no double delivery)", async () => {
    const d = fakeDeps({ deleteRecording: mock(async () => Promise.reject(new Error("500"))) });
    await runJob(env, voicemail, 1, d);
    expect(d.sendVoicemail).toHaveBeenCalledTimes(1);
  });
  test("voicemail: Whisper failure retries, then delivers without transcript", async () => {
    const failing = () => fakeDeps({ transcribe: mock(async () => Promise.reject(new Error("AI 503"))) });
    const early = failing();
    await expect(runJob(env, voicemail, WHISPER_ATTEMPTS - 1, early)).rejects.toBeInstanceOf(RetryableError);
    expect(early.sendVoicemail).not.toHaveBeenCalled();

    const last = failing();
    await runJob(env, voicemail, WHISPER_ATTEMPTS, last);
    expect(last.sendVoicemail.mock.calls[0][1].transcript).toBe(TRANSCRIPTION_FAILED);
    expect(last.deleteRecording).toHaveBeenCalled();
  });
  test("missed: notice only, never touches Twilio", async () => {
    const d = fakeDeps();
    await runJob(env, { kind: "missed", reason: "no-message", from: "+1555", callSid: "CA2" }, 1, d);
    expect(d.sendMissedCall).toHaveBeenCalledWith(env, "+1555", "no-message");
    expect(d.deleteRecording).not.toHaveBeenCalled();
  });
  test("call-ended: no recording -> hung up during greeting", async () => {
    const d = fakeDeps();
    await runJob(env, { kind: "call-ended", callSid: "CA3", from: "+1555" }, 1, d);
    expect(d.countCallRecordings).toHaveBeenCalledWith(env, "CA3");
    expect(d.sendMissedCall).toHaveBeenCalledWith(env, "+1555", "hung-up-during-greeting");
  });
  test("call-ended retry with no recording -> hedged notice (voicemail may have been delivered + deleted)", async () => {
    const d = fakeDeps();
    await runJob(env, { kind: "call-ended", callSid: "CA3", from: "+1555" }, 2, d);
    expect(d.sendMissedCall).toHaveBeenCalledWith(env, "+1555", "hung-up-during-greeting-unconfirmed");
  });
  test("unknown job kind -> permanent", async () => {
    await expect(runJob(env, { kind: "bogus" } as unknown as Job, 1, fakeDeps())).rejects.toBeInstanceOf(PermanentError);
  });
  test("call-ended: a recording exists -> /recording handles it, no notice", async () => {
    const d = fakeDeps({ countCallRecordings: mock(async () => 1) });
    await runJob(env, { kind: "call-ended", callSid: "CA3", from: "+1555" }, 1, d);
    expect(d.sendMissedCall).not.toHaveBeenCalled();
  });
});

describe("retryDelaySec", () => {
  test("follows BACKOFF_SEC, repeats the last, honours retry_after, caps at 24 h", () => {
    expect(retryDelaySec(1)).toBe(30);
    expect(retryDelaySec(2)).toBe(120);
    expect(retryDelaySec(99)).toBe(BACKOFF_SEC.at(-1)!);
    expect(retryDelaySec(1, 45.2)).toBe(46);
    expect(retryDelaySec(1, 10)).toBe(30);
    expect(retryDelaySec(1, 999_999)).toBe(7_200);
  });
});

describe("handleQueue", () => {
  test("success -> ack", async () => {
    const m = fakeMsg(voicemail);
    await handleQueue(batch(QUEUE, m.msg), env, fakeDeps());
    expect(m.calls).toEqual({ ack: 1, retry: [] });
  });
  test("transient failure -> retry with backoff for the attempt", async () => {
    const m = fakeMsg(voicemail, 2);
    const d = fakeDeps({ sendVoicemail: mock(async () => Promise.reject(new TypeError("network"))) });
    await handleQueue(batch(QUEUE, m.msg), env, d);
    expect(m.calls).toEqual({ ack: 0, retry: [{ delaySeconds: 120 }] });
  });
  test("Telegram 429 retry_after longer than backoff wins", async () => {
    const m = fakeMsg(voicemail, 1);
    const d = fakeDeps({ sendVoicemail: mock(async () => Promise.reject(new RetryableError("429", 90))) });
    await handleQueue(batch(QUEUE, m.msg), env, d);
    expect(m.calls.retry).toEqual([{ delaySeconds: 90 }]);
  });
  test("permanent failure -> give-up notice + ack, recording kept", async () => {
    const m = fakeMsg(voicemail);
    const d = fakeDeps({ sendVoicemail: mock(async () => Promise.reject(new PermanentError("Telegram 400 bad request"))) });
    await handleQueue(batch(QUEUE, m.msg), env, d);
    expect(m.calls).toEqual({ ack: 1, retry: [] });
    expect(d.sendText.mock.calls[0][1]).toContain("kept in Twilio as RE1");
    expect(d.deleteRecording).not.toHaveBeenCalled();
  });
  test("permanent failure whose notice also fails still acks", async () => {
    const m = fakeMsg(voicemail);
    const d = fakeDeps({
      sendVoicemail: mock(async () => Promise.reject(new PermanentError("400"))),
      sendText: mock(async () => Promise.reject(new PermanentError("400"))),
    });
    await handleQueue(batch(QUEUE, m.msg), env, d);
    expect(m.calls.ack).toBe(1);
  });
  test("call-ended without list permission (401) -> permanent, ack", async () => {
    const m = fakeMsg({ kind: "call-ended", callSid: "CA3", from: "+1555" });
    const d = fakeDeps({ countCallRecordings: mock(async () => Promise.reject(new PermanentError("Twilio list 401"))) });
    await handleQueue(batch(QUEUE, m.msg), env, d);
    expect(m.calls).toEqual({ ack: 1, retry: [] });
  });
  test("recording 404: retried at first, then assumed delivered", async () => {
    const gone = () => fakeDeps({ fetchRecordingMp3: mock(async () => Promise.reject(new RecordingGoneError("404"))) });
    const early = fakeMsg(voicemail, 1);
    await handleQueue(batch(QUEUE, early.msg), env, gone());
    expect(early.calls.retry.length).toBe(1);

    const late = fakeMsg(voicemail, GONE_ATTEMPTS);
    const d = gone();
    await handleQueue(batch(QUEUE, late.msg), env, d);
    expect(late.calls).toEqual({ ack: 1, retry: [] });
    expect(d.sendText.mock.calls[0][1]).toContain("no longer in Twilio");
  });
  test("dead-letter queue -> give-up notice + ack, nothing else runs", async () => {
    const m = fakeMsg(voicemail, 7);
    const d = fakeDeps();
    await handleQueue(batch(DEAD_LETTER_QUEUE, m.msg), env, d);
    expect(m.calls).toEqual({ ack: 1, retry: [] });
    expect(d.sendText.mock.calls[0][1]).toContain("could not be delivered: retries exhausted");
    expect(d.fetchRecordingMp3).not.toHaveBeenCalled();
  });
  test("dead-letter notice failing -> retry", async () => {
    const m = fakeMsg(voicemail, 1);
    const d = fakeDeps({ sendText: mock(async () => Promise.reject(new TypeError("network"))) });
    await handleQueue(batch(DEAD_LETTER_QUEUE, m.msg), env, d);
    expect(m.calls.retry.length).toBe(1);
  });
});

describe("Telegram error classes", () => {
  const realFetch = globalThis.fetch;
  const telegramReturns = (status: number, body: unknown) => {
    globalThis.fetch = mock(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  };

  test("401/400 (config the user can fix) -> retryable", async () => {
    try {
      telegramReturns(401, { ok: false, description: "Unauthorized" });
      await expect(sendText(env, "x")).rejects.toBeInstanceOf(RetryableError);
      telegramReturns(400, { ok: false, description: "chat not found" });
      await expect(sendText(env, "x")).rejects.toBeInstanceOf(RetryableError);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  test("429 carries retry_after; 413 is permanent", async () => {
    try {
      telegramReturns(429, { ok: false, parameters: { retry_after: 42 } });
      const err = await sendText(env, "x").catch((e) => e);
      expect(err).toBeInstanceOf(RetryableError);
      expect(err.retryAfterSec).toBe(42);
      telegramReturns(413, { ok: false, description: "Request Entity Too Large" });
      await expect(sendText(env, "x")).rejects.toBeInstanceOf(PermanentError);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  test("error text never contains the bot token", async () => {
    try {
      telegramReturns(500, { ok: false, description: "Internal" });
      const err = await sendText({ ...env, TELEGRAM_BOT_TOKEN: "123:SECRET" } as Env, "x").catch((e) => e);
      expect(String(err)).not.toContain("SECRET");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
