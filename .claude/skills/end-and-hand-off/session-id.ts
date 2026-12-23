#!/usr/bin/env bun
// Prints the current Claude Code session id for this repo.
// Claude Code stores each session's transcript as ~/.claude/projects/<cwd with "/" -> "-">/<session-id>.jsonl;
// the most recently modified transcript is the running session. CLAUDE_SESSION_ID wins if set.
// Usage: bun .claude/skills/end-and-hand-off/session-id.ts [--all]   (--all lists recent sessions too)
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const fromEnv = process.env.CLAUDE_SESSION_ID?.trim();
const dir = join(homedir(), ".claude", "projects", process.cwd().replaceAll("/", "-"));

let sessions: { id: string; mtime: Date }[] = [];
try {
  sessions = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => ({ id: f.slice(0, -".jsonl".length), mtime: statSync(join(dir, f)).mtime }))
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
} catch {
  // no transcript dir
}

const id = fromEnv || sessions[0]?.id;
if (!id) {
  console.error(`No session id: CLAUDE_SESSION_ID unset and no transcripts in ${dir}`);
  process.exit(1);
}
console.log(id);
if (process.argv.includes("--all")) {
  for (const s of sessions.slice(0, 5)) console.error(`${s.id}  ${s.mtime.toISOString()}`);
}
