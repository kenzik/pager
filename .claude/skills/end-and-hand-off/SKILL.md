---
name: end-and-hand-off
description: End the current session and hand off to the next one. Updates the git-ignored HANDOFF.md (current state plus a per-session log of session id, date and summary), and updates any repo documentation the session made stale (README, config comments, schedule header, .dev.vars.example) through a PR. Use when the user runs /end-and-hand-off or says "end the session", "hand off", "wrap up", "write the handoff", or "update HANDOFF.md". Fans out parallel subagents to gather state and audit docs.
---

# end-and-hand-off

Close out a working session so a brand-new session can continue cold:
1. **`HANDOFF.md`** (repo root, **git-ignored, never committed**): the current state plus a session log that is only ever added to.
2. **Repo docs** the session made stale: fixed on a branch and PR'd. `main` is protected, so docs never go straight to main.

## Rules

- **Fan out subagents** for gathering and auditing (step 2). Don't do that work inline.
- Subagents are **read-only**: no edits, deploys, merges, pushes, branch switches, secret changes, Twilio/Cloudflare writes, or calls. They return findings and **proposed** doc edits. The orchestrator applies them.
- **Never write secret values** (tokens, auth tokens, API keys/SIDs, chat IDs) anywhere: not in HANDOFF.md, docs or subagent reports. Name the secret and where it lives.
- Facts need evidence (command + result + time). Mark anything not verified this run as *unverified*.
- **Don't merge the docs PR** unless the user asked for it in this session. A merge to `main` deploys to production.
- **Never rewrite or drop past session-log rows.** Add a row, or update this session's own row if the skill runs twice.

## Workflow

### 0. Identify the session

```bash
SESSION_ID=$(bun .claude/skills/end-and-hand-off/session-id.ts)   # newest transcript, or $CLAUDE_SESSION_ID
date "+%Y-%m-%d %H:%M %Z"
git rev-parse --short origin/main
```
Cross-check the ID against any session-scoped path seen in this conversation (task output and tool-result
paths contain it). If several sessions are running at once, the newest transcript may be another session's;
use the one that matches.

### 1. Collect what only this session knows (orchestrator)

Subagents can't see the conversation. Write down:
- **Accomplished**: what changed, with PRs, commits and deploys. This feeds the 1–2 line session summary.
- **Decisions and why**, and new **user preferences**.
- **Waiting on the user**: unanswered questions, promised follow-ups, PRs left open.
- **Failed attempts and gotchas** found.

Read the existing `HANDOFF.md`, if any, to keep the session log and anything still relevant. The last log row's
`main` SHA is the baseline for "what changed since the last handoff": `git log --oneline <sha>..origin/main`.
No log rows yet (first handoff)? Use the full history: `git log --oneline origin/main`.

### 2. Fan out subagents in ONE message (parallel, `general-purpose`)

Give each one the Rules above and ask for one markdown section back. Run **A, B and D always**. Run **C** if the
session deployed, changed live config or the Twilio setup, or if live state hasn't been verified in the last handoff.

**A. Repo & code**:
- `git fetch -q`, `git status -sb`, branches not merged into `origin/main`
- `git log --oneline <last-handoff-sha>..origin/main` (full `git log --oneline origin/main` on the first handoff)
- Architecture and key-file map changes
- Greeting schedule plus `bun run greetings`
- `bun run typecheck` and `bun run test` (counts)
- TODO/FIXME markers and half-finished work

**B. GitHub & CI** (`kenzik/pager`):
- Visibility
- Open PRs (state, mergeable, what each waits on)
- Recent runs (`gh run list --limit 5`) with outcome and duration
- Effective rules on `main` (`gh api repos/kenzik/pager/rules/branches/main`)
- Secret **names** (`gh secret list`)
- Detected license

**C. Live system** (read-only; never POST `/recording`):
- Unsigned `/voice` → 403. Signed `/voice` via
  `PAGER_URL=https://pager.david-f70.workers.dev bun scripts/twilio-post.ts /voice From=+15551234567 CallSid=CAhandoff`
  → which slot and file, compared with America/New_York time.
- Every file in `src/greetings.generated.ts` (after `bun scripts/build-greetings.ts`) returns 200 live and is byte-identical to `public/`.
- `npx wrangler deployments list`: the active version.
- Twilio via `.dev.vars` (`set -a; . ./.dev.vars; set +a`, SID + Auth Token, GET only, never echo):
  - `voice_url` for +16614435763
  - the last 5 calls
  - leftover non-`absent` recordings (a leftover means a failed delivery)
  - recent Monitor alerts

**D. Docs audit**: compare every doc surface with the code on `origin/main` **and the session's changes** (pass it
the step-1 "Accomplished" list):
- `README.md`
- `wrangler.jsonc` comments
- the `src/greeting-schedule.ts` header
- `.dev.vars.example`
- `.claude/skills/*/SKILL.md`
- `package.json` scripts
- `scripts/*.ts` header comments and `.gitignore` comments

Return a list of **exact proposed edits** (file, old text, new text, reason). Include only real inaccuracies or
things the session added that need documenting. No rewrites for style.

### 3. Apply doc edits (orchestrator), only if D found any

```bash
git switch -c docs/handoff-$(date +%Y%m%d) origin/main     # or reuse this session's open branch
# apply edits; then:
bun run typecheck && bun run test
git commit -am "docs: <summary>" && git push -u origin HEAD
gh pr create --title "docs: <summary>" --body "<what and why>"   # no AI attribution
git switch main
```
Merge only if the user asked: `gh pr merge N --squash --delete-branch`, then `gh run watch <id> --exit-status`.
Otherwise list the PR under "Waiting on the user".

### 4. Write `HANDOFF.md` (orchestrator)

Refresh every section from the subagent reports plus step 1. Keep it under ~250 lines. Structure:

```markdown
# pager: session handoff
_Updated: <date time TZ> · session `<SESSION_ID>` · `main` @ <sha> · live: <in sync | differs: …>_

> Git-ignored. Maintained by `/end-and-hand-off` (`.claude/skills/end-and-hand-off/`). No secret values.

## Session log
| Date | Session ID | `main` at handoff | Summary |
|------|------------|-------------------|---------|
| <YYYY-MM-DD> | `<full session id>` | `<sha>` | <1-2 lines: what was accomplished> |
| … older rows, newest first, never edited … |

## What this is
## Current state            (verified, with evidence and time)
## Waiting on the user       (open PRs, questions, actions)
## Decisions & preferences   (decision → why; user working preferences)
## How to work here
## Key files
## Config & secrets          (names and locations only)
## Gotchas
## Suggested next steps      (ranked)
```

Resume command for the next session: `claude --resume <SESSION_ID>` (only if they want the old transcript;
HANDOFF.md is meant to be enough without it).

### 5. Verify, then report

```bash
git check-ignore -q HANDOFF.md && echo ignored                          # must print "ignored"
grep -q "$SESSION_ID" HANDOFF.md && echo "session row present"
set -a; . ./.dev.vars; set +a
for v in "$TWILIO_ACCOUNT_SID" "$TWILIO_AUTH_TOKEN" "$TWILIO_API_KEY_SID" "$TWILIO_API_KEY_SECRET" "$TELEGRAM_BOT_TOKEN" "$TELEGRAM_CHAT_ID"; do
  [ -n "$v" ] && grep -qF "$v" HANDOFF.md && echo "SECRET LEAK"         # must print nothing
done; true
git status -sb                                                          # back on main, clean
```

Tell the user in 3–6 lines: the session summary row, the docs PR (link and whether merged), and the top items
waiting on them.
