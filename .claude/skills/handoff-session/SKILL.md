---
name: handoff-session
description: Create or refresh HANDOFF.md, a git-ignored briefing that lets a brand-new Claude session pick up the pager project cold. Use when the user runs /handoff-session or says "handoff", "hand off", "write a handoff", "update the handoff", "wrap up the session", or is ending a session. Always fans out parallel subagents to gather current state.
---

# handoff-session

Maintain `HANDOFF.md` at the repo root: everything a fresh session needs to continue this project
without the conversation history. It is **git-ignored and never committed**.

## Rules

- **Always fan out subagents** for the gathering work (step 2). Don't gather it inline.
- Subagents are **read-only**. No deploys, merges, pushes, branch changes, secret changes, or Twilio/Cloudflare writes.
- **Never write secret values** (tokens, auth tokens, API keys, chat IDs) to HANDOFF.md or into subagent reports. Name the secret and say where it lives.
- State facts with evidence (command + result + time). Mark anything not verified this run as *unverified*.
- Refresh the whole file each run. Don't just append. Keep it under ~250 lines.

## Workflow

### 1. Collect what only this session knows (orchestrator, before fanning out)

Subagents can't see the conversation. From it, note:
- Decisions made and **why**, plus user preferences (e.g. how they deploy, review, name things)
- Requests in flight, promises made, questions waiting on the user
- Anything tried that failed, and gotchas found

Also read the existing `HANDOFF.md` (if any) so nothing still relevant gets dropped.

### 2. Fan out three subagents in ONE message (parallel, `general-purpose`)

Give each one the rules above and ask for a markdown section back: facts, evidence, open questions.

**A. Repo & code**: in `/Volumes/ARCHIVE/Source/kenzik/pager`:
- `git status -sb`, current branch, `git log --oneline -15`, local and remote branches not merged into `origin/main`
- Architecture in a few lines: request flow `/voice` → `/recording` → Whisper → Telegram → delete. Key files and their roles (`src/*.ts`, `src/greeting-schedule.ts`, `scripts/*`, `wrangler.jsonc` vars, `public/greetings/<slot>/`)
- Current greeting schedule slots, plus the files in each slot (`bun run greetings`)
- `bun run typecheck` and `bun run test` results (pass/fail counts)
- TODO/FIXME markers and anything half-finished in the working tree

**B. GitHub & CI**: repo `kenzik/pager`:
- Repo visibility. Open PRs (`gh pr list`) with title, branch, mergeable state and what each is waiting on
- Recent workflow runs (`gh run list --limit 5`) and their outcome
- Branch protection: `gh api repos/kenzik/pager/rules/branches/main`
- Repo secret **names only** (`gh secret list`), and which required ones are missing (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`)
- Summary of `.github/workflows/*` on `main` and on open PR branches

**C. Live system** (read-only):
- Live Worker `https://pager.david-f70.workers.dev`:
  - An unsigned POST to `/voice` should return 403
  - A signed request should return the current greeting: `PAGER_URL=https://pager.david-f70.workers.dev bun scripts/twilio-post.ts /voice From=+15551234567 CallSid=CAhandoff`
  - Each file in `src/greetings.generated.ts` should return 200 from the live Worker
- Whether live matches `main` (live TwiML/assets vs. the local build)
- Twilio, read-only, using credentials from `.dev.vars` (load with `set -a; . ./.dev.vars; set +a`, and never echo them):
  - the number's `voice_url`
  - the last 5 calls to +16614435763
  - any recordings still present (a recording left behind means delivery failed)
  - recent error notifications
- `npx wrangler whoami` (auth may be absent in non-interactive shells; just report it)

### 3. Write `HANDOFF.md` (orchestrator)

Use this structure:

```markdown
# pager: session handoff
_Updated: <ISO datetime, timezone> · branch <x> @ <sha> · live: <in sync with main | differs: …>_

## What this is            (2-3 lines)
## Current state           (what works, verified, with evidence)
## In flight / waiting      (open PRs, pending user actions, unanswered questions)
## Decisions & preferences  (decision → why; user working preferences)
## How to work here         (branch + PR → merge deploys; checks; local dev; signed test requests)
## Key files                (path → purpose)
## Config & secrets         (where each lives; names only)
## Gotchas                  (things that bit us, non-obvious behavior)
## Suggested next steps     (ranked)
```

### 4. Verify before reporting

```bash
git check-ignore -q HANDOFF.md && echo "ignored"                      # must print "ignored"
set -a; . ./.dev.vars; set +a
for v in "$TWILIO_AUTH_TOKEN" "$TWILIO_API_KEY_SECRET" "$TELEGRAM_BOT_TOKEN" "$TWILIO_API_KEY_SID" "$TELEGRAM_CHAT_ID"; do
  [ -n "$v" ] && grep -qF "$v" HANDOFF.md && echo "SECRET LEAK"         # must print nothing
done; true
```

Then give the user a 3-5 line summary: what changed since the last handoff, and the top open items.
