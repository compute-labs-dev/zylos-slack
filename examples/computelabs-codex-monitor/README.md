# Compute Labs Codex Slack monitor

This profile gives Compute Labs one consistent agent identity: routine Codex
project messages are posted by the dedicated `AX Local Agent` bot (`CL Codex
Monitor` until 2026-10-12; same app and token), and replies
inside those bot-owned task threads can resume read-only triage without an
additional mention. Ordinary channel conversation never reaches Codex.

The deterministic intake boundary accepts only:

- an explicit mention of the monitor bot from an allowed sender; or
- a reply from an allowed sender inside an unexpired thread registered by the
  bot sender.

`smart` mode is forbidden for this profile. Relevance is not delegated to a
model until channel, sender, and task-thread ownership have all been checked.

## Slack app boundary

Create the app from `slack-app-manifest.yaml`, install it in the Compute Labs
workspace, generate an app-level `xapp-` token with `connections:write`, and
invite the bot only to `#engineering-internal` and `#eng-ax-codex`.

The manifest intentionally omits public-channel, direct-message, file read or
write, admin, and workspace-wide scopes. `groups:history` reads only private
channels the installed bot has joined. Attachments are ignored; add
`files:read` only after a separate decision that they are needed.

## Credentials

Store credentials in `~/creds/slack/cl-codex-monitor.env` with mode `0600`:

```bash
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_RECEIVER_COMMAND=/absolute/path/to/node
SLACK_RECEIVER_ARGS_JSON='["/absolute/path/to/zylos-slack/scripts/codex-triage.js"]'
SLACK_RECEIVER_TIMEOUT_MS=600000
SLACK_RECEIVER_MAX_QUEUE=20
SLACK_RECEIVER_FAILURE_MENTION=U06TDSQR7BJ
SLACK_MESSAGE_LOGGING=disabled
CODEX_TRIAGE_BIN=/absolute/path/to/node
CODEX_TRIAGE_ARGS_JSON='["/absolute/path/to/codex.js"]'
CODEX_TRIAGE_ROOT=/Users/xingfanxia/projects/work/cl/financing-platform/cl-backend-monorepo
CODEX_TRIAGE_CONTEXT_FILE=/Users/xingfanxia/projects/work/cl/SLACK-CODEX-MONITOR.md
CODEX_TRIAGE_MODEL=gpt-6-sol
CODEX_TRIAGE_REASONING=medium
```

Use absolute paths for Node and both JavaScript entrypoints. A LaunchAgent does
not inherit the interactive shell's `PATH`. Keep JSON arrays single-quoted when
the launcher loads this file with `source`. Never print or persist token values.

For a receiver using the Azure OpenAI-compatible endpoint, set this trusted
operator option in its runtime environment:

```bash
CODEX_TRIAGE_OPENAI_BASE_URL=https://ax-useast-resource.services.ai.azure.com/openai/v1
```

The receiver passes this URL after `codex exec`, alongside its other config
options. Keep `CODEX_TRIAGE_ARGS_JSON` for launcher arguments such as the
`codex.js` path: Codex 0.155.1 can drop config overrides placed before `exec`
when it also receives config options after `exec`. The receiver ignores ambient
Codex config, so it cannot inherit the parent agent's provider URL. Its isolated
`CODEX_TRIAGE_CODEX_HOME/auth.json` must already hold the matching provider
authentication; do not put credentials in the URL or command arguments.

The receiver has no shell and no repository access: it answers only from the
thread and `CODEX_TRIAGE_CONTEXT_FILE`. The default Sol/medium choice is supported
by the [September 22 synthetic CLI comparison](model-evaluation-20260922.md).

## Bot-authored outbound messages

Interactive Codex sessions must send routine Compute Labs project coordination
through the dedicated wrapper, not through a user-authenticated Slack connector:

```bash
printf '%s\n\n%s\n' '*Review requested*' 'Please review PR #123.' | cl-codex-slack-send \
  --channel C0BNXPB86RW \
  --task AX-143
```

The command posts as the bot, then stores only `channel`, `thread_ts`, task
label, creation time, and expiry under
`~/zylos/components/slack/task-threads/`. It never stores the Slack message
body. The default thread lifetime is 30 days and the maximum is 90 days.

To reply as the bot without creating another task root:

```bash
printf '%s\n' 'Follow-up' | cl-codex-slack-send \
  --channel C0BNXPB86RW \
  --task AX-143 \
  --thread-ts 1786645179.152059
```

During the AX-to-bot transition, adopt one explicitly identified legacy task
thread before replying to it:

```bash
cl-codex-slack-adopt-thread \
  --channel C0BNXPB86RW \
  --thread-ts 1786574361.203089 \
  --task AX-143 \
  --expected-author U06TDSQR7BJ
```

This command does not search Slack. It fetches only the exact parent, verifies
that it is a human-authored root by the expected user and no more than 30 days
old, then creates a seven-day registry entry (30-day maximum). Message content
is never persisted. Do not bulk-adopt AX history.

## Runtime

For a first install, copy `config.json` to `~/zylos/components/slack/config.json`. An
upgrade keeps the existing file: it may list more channels. The production
LaunchAgent starts the Socket Mode listener at login and restarts it only after
an unexpected failure. Setting `enabled` to `false` causes a clean stop.

## Acceptance checklist

- `auth.test` identifies only the dedicated monitor bot.
- A bot sender root is visible as `AX Local Agent` and creates one mode-`0600`
  content-free task-thread record.
- A Robert or Matt reply in that root reaches one read-only Codex triage run and
  any response is posted by the bot in the same thread, or at the top level of the
  channel's `responseChannel` when it has one (`#engineering-internal`).
- A Robert or Matt message in an unrelated thread or at channel top level
  produces no Codex run, reaction, or reply.
- An explicit bot mention from an allowed sender still works.
- Messages from other senders never start a run. Their replies in a thread are part of
  its context when an allowed sender's message does.
- Replaying the same Slack event produces no second run or reply.
- Expired, malformed, cross-channel, and path-like registry values fail closed.
- The generated Codex command contains `--ephemeral --sandbox read-only`,
  `--disable shell_tool` and `approval_policy="never"`.
- No Slack message content appears in the task-thread or receiver-dedup stores.
