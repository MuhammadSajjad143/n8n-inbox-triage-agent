# debug-demo — deliberately broken variants

Four copies of the [Inbox Triage Agent](../workflows/inbox-triage-agent.json), each
carrying **one intentional, realistic fault**. They exist as demo material for a
workflow **fix & debug** service: import one, watch it fail (or silently misbehave),
then diagnose it with the [DEBUG-PLAYBOOK](DEBUG-PLAYBOOK.md).

These are not bugs in the main workflow — the version in `../workflows/` is the
fixed, hardened one. This folder is the "before" picture, on purpose.

| File | One-line fault |
|---|---|
| `broken-a-silent-mapping.json` | Sheets mapping points at keys that no longer exist — green runs, empty cells |
| `broken-b-no-validation.json` | Raw `JSON.parse` on the LLM reply, no validation/fallback — crashes on a code fence |
| `broken-c-no-retry.json` | No retry + tight timeout on the AI call — intermittent failures under load |
| `broken-d-if-logic.json` | Alert condition `OR` flipped to `AND` — Slack alerts never fire |

Import them like the main workflow (`Workflows → Import from file`), attach the
same credentials, and fill the same Workflow Config placeholders.
