# Debug Playbook — four real failure patterns, diagnosed

Companion material for the **fix & debug** gig. Each variant in this folder is the
[Inbox Triage Agent](../workflows/inbox-triage-agent.json) with **one deliberate,
realistic fault** — the kind that actually lands in a debugging inbox. This is a
demo built on my own workflow and presented as such.

| Variant | File | Fault | Run status |
|---|---|---|---|
| A | `broken-a-silent-mapping.json` | Sheets mapping references `$json.Category` (capital C) after an upstream refactor emits `category` | 🟢 green — but writes blank cells |
| B | `broken-b-no-validation.json` | Naive `JSON.parse()` on the LLM reply; validation/retry/fallback removed; prompt invites a markdown code block | 🔴 dies mid-run |
| C | `broken-c-no-retry.json` | No retry on the AI call, 2.5 s timeout, busy free-pool model | 🟠 intermittent — mixed green/red history |
| D | `broken-d-if-logic.json` | Alert IF combinator flipped `OR → AND` | 🟢 green — Slack never fires |

---

## A — Silent mapping failure

**Symptom the client reports:** "It says it works but my sheet is empty."

**What the execution log shows:** every run *Succeeded*, every node green. Open the
latest execution → **Log to Google Sheets** node → INPUT panel clearly shows
`category: "sales", urgency: 4, summary: "…"` — OUTPUT row shows `Category: "",
Urgency: "", Summary: ""`. n8n surfaces **no error at all**: an expression that
resolves to a missing property returns an empty string by design.

**Diagnosis chain:**
1. Reproduce once, then open the **last node that touches the bad data** (the Sheets
   append) and compare its INPUT panel against what actually landed in the sheet.
   Input good + output blank = mapping problem, not an API problem.
2. Open the column mapping and read every expression literally. Look for case
   mismatches (`$json.Category` vs `category`), renamed keys, or a stale
   `$json.data.…` prefix from an older node layout.
3. Confirm upstream: run the previous node alone and check its actual output key
   names. The mismatch is now visible side-by-side.

**Fix:** correct the three expressions to the real key names. **Hardening:** keep
key names lowercase and identical end-to-end; after any refactor, re-open every
downstream mapping that consumes renamed fields (n8n will not warn you).

---

## B — Unhandled AI output crash

**Symptom:** "It worked for two days, now every run fails."

**What the execution log shows:** status **Error** (red row in Executions). The run
stops at **Parse AI Output**; downstream nodes grey (never ran). Error panel:

```
SyntaxError: Unexpected token '`', "```json
{…" is not valid JSON
    at JSON.parse (<anonymous>) [line 2]
```

**Root cause:** the system prompt asks the model to "return the result as JSON in a
code block", and the parser calls `JSON.parse()` directly on the reply. The moment
the model obliges with ```` ```json ```` fences — which is exactly what it was told
to do — the parse throws, and there is no validation, retry, or fallback to catch it.

**Diagnosis chain:**
1. Open the failed execution → the red node names the crime: `JSON.parse` +
   `Unexpected token '`'`. The backtick in the error text is the giveaway — that's
   a markdown fence, not malformed model output.
2. Look at the Code node's INPUT: the raw LLM reply is right there, fences visible.
3. Read the prompt in Workflow Config — it literally requests a code block. The
   prompt and the parser disagree about the contract.

**Fix (what the working version does):** strip fences before parsing, validate
category/urgency/summary against a hard contract, retry once with a stricter
JSON-only prompt, and fall back to `other` so a bad reply can never kill the run.
Paste-ready snippet:

```javascript
let raw = String($json.choices?.[0]?.message?.content ?? '').trim();
raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
let parsed = null;
try { parsed = JSON.parse(raw); }
catch (e) { const m = raw.match(/\{[\s\S]*\}/); if (m) { try { parsed = JSON.parse(m[0]); } catch {} } }
```

---

## C — Rate limits & timeouts, no retry

**Symptom:** "Sometimes it works, sometimes it doesn't. Nothing changed."

**What the execution log shows:** the Executions list is a **mix of Succeeded and
Error** with no visible pattern. Every failed run stops at **Classify Email with
AI**. Two flavours of error text, depending on which way it dies:

```
The service is receiving too many requests from you
429 – "google/gemma-4-31b-it:free is temporarily rate-limited upstream.
Please retry shortly, or add your own key to accumulate your rate limits"
```
```
timeout of 2500 ms exceeded
```

**Diagnosis chain:**
1. In the Executions list, check **where** every red run stops. Same node every
   time + intermittent = external dependency, not logic.
2. Open two failed runs and read the raw error: `429` / `timeout` — the provider is
   throttling or slow, and the node has **no retry configured**, so one slow
   response kills the whole run.
3. Check the node settings panel: Retry On Fail off, timeout tighter than the
   provider's real latency. Works in testing (low volume), dies in production.

**Fix:** enable Retry On Fail (3×, 5 s spacing), raise the timeout to realistic
latency, route the error output to a logging lane instead of crashing, and — for
free-pool models — switch to a less contended model or a paid tier for volume.

---

## D — Alert condition never fires

**Symptom:** "The workflow runs fine but nobody ever gets the Slack alert."

**What the execution log shows:** everything green. Open an execution →
**Sales or Urgent?** shows `1 item → true: 0 items / false: 1 item` on an email that
is obviously a sales lead. **Alert Team on Slack** is grey: never executed. No error
text anywhere — this is a logic bug, not a failure.

**Root cause:** the condition combinator was flipped from **OR** to **AND**:
`category == "sales" AND urgency >= 4`. A sales lead with urgency 3 no longer
qualifies; an urgent support issue never qualifies. The cousin bug — inverting the
operator to `urgency <= 4` — produces the opposite: an alert on every routine email
until the channel gets muted.

**Diagnosis chain:**
1. Feed one email through that should *definitely* alert. Watch the IF node's
   item counts: `true: 0` on an obvious positive proves the condition, not the data.
2. Open the IF node and read the condition as a sentence, out loud, with the
   real values plugged in: "sales AND urgency ≥ 4 — this email is sales with
   urgency 3 — false." The bug states itself.
3. Check operator types too: comparing a string `"4"` against number `4` in strict
   mode is the same family of bug (n8n's type validation setting decides whether
   that errors or silently mismatches).

**Fix:** restore `OR`, and pin a test email that exercises each branch so the
condition is re-verified after any edit.

---

## Notes for captures

- Variants B and C fail **before** any Gmail/Sheets write — safe to execute with the
  pinned sample email, one click, no side effects that matter.
- Variants A and D need a **green end-to-end run** to tell their story — run them
  with a real unread test email so the Gmail label/mark-read steps also succeed.
- **Redaction:** the account email appears in ① node INPUT/OUTPUT panels wherever a
  message's `from`/`to` is visible, ② the Errors/Triage sheet's sender column,
  ③ Slack alert "From:" lines. Keep detail panels closed in wide shots, or redact
  in post before publishing.
