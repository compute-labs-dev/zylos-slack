# zylos-slack

Slack communication channel for [Zylos](https://github.com/zylos-ai).

## Features

- **Socket Mode** (default) — no public URL needed
- **Webhook mode** — for environments with public endpoints
- DM, channel, private channel and group DM (mpim) message handling
- Session groups for multi-session zylos-core: one conversation per DM, channel and channel thread (see SKILL.md)
- Thread-aware replies
- File/image upload and download
- Access control (DM policy + per-channel allowlists)
- Channel modes: `mention` (explicit @mentions only), `smart` (every allowed
  message wakes the agent), `observe` (every allowed message is kept as
  context; only explicit @mentions wake the agent) and `task` (@mentions, plus
  replies in threads the bot started with `scripts/codex-monitor-send.js`)
- Markdown formatting via Slack blocks
- Typing indicators
- Admin CLI for runtime configuration
- Optional shell-free external receiver for bounded agent runtimes
- Durable, content-free event deduplication for external receivers

## Setup

### 1. Create Slack App

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → Create New App
2. Choose "From scratch", name your app, select workspace
3. Under **OAuth & Permissions**, add these Bot Token Scopes:
   - `app_mentions:read`
   - `channels:history`
   - `channels:read`
   - `chat:write`
   - `files:read`
   - `files:write`
   - `groups:history`
   - `groups:read`
   - `im:history`
   - `im:read`
   - `im:write`
   - `mpim:history`
   - `mpim:read`
   - `reactions:read`
   - `reactions:write`
   - `users:read`
   - `users:read.email` (only for widget bug reports, below)
4. Install the app to your workspace (reinstall it after adding scopes)
5. Copy the **Bot User OAuth Token** (`xoxb-...`)

### 2. Enable Socket Mode

1. Under **Settings → Socket Mode**, enable Socket Mode
2. Generate an **App-Level Token** with `connections:write` scope (`xapp-...`)

### 3. Enable Events

1. Under **Event Subscriptions**, enable events
2. Subscribe to bot events:
   - `message.im`
   - `message.channels`
   - `message.groups`
   - `message.mpim`
   - `app_mention`
   - `reaction_added` (for `:bug:` reports in `observe` channels; needs
     `reactions:read`)

### 4. Configure Environment

Add to `~/zylos/.env`:

```bash
SLACK_BOT_TOKEN=xoxb-your-bot-token
SLACK_APP_TOKEN=xapp-your-app-token
```

### 5. Install Component

```bash
zylos add slack
```

## Optional external receiver

By default incoming messages go to the Zylos C4 bridge. A dedicated automation
can instead set `SLACK_RECEIVER_COMMAND` to an executable. The message is sent
as JSON on stdin; no Slack text is interpolated into a shell command. Stdout is
posted back to the original Slack thread, while an exact `[SKIP]` produces no
reply. Receiver event IDs are claimed in a mode-`0600` content-free dedup store
so Socket Mode reconnects do not repeat the automation.

```bash
SLACK_RECEIVER_COMMAND=/absolute/path/to/receiver
SLACK_RECEIVER_ARGS_JSON='[]'
SLACK_RECEIVER_TIMEOUT_MS=600000
SLACK_RECEIVER_MAX_QUEUE=20
SLACK_RECEIVER_FAILURE_MENTION=U0123456789
```

The Compute Labs read-only Codex profile uses `task` mode, so the team's replies in
threads the bot started can resume bounded triage and no other conversation does. See
[`examples/computelabs-codex-monitor`](examples/computelabs-codex-monitor/README.md).

## Channel ownership

Channel admission applies to every sender, including the configured owner.
An owner cannot bypass disabled groups, channel or sender allowlists, or the
explicit bot mention required by `mention` mode. Previous participation in a
thread does not count as a new mention. DM and workflow-action permissions use
their existing policies.

Use `smart` mode only for a channel this bot owns for ordinary conversation.
Use `observe` mode when the bot should answer only explicit @mentions but still
see the surrounding conversation: allowed non-mention messages, including
thread replies, are recorded in the channel/thread history (in memory, so a
restart clears it) and logged, without a reaction, attachment download or
agent dispatch. An @mention is then dispatched like a `smart` message, with
that history as `<group-context>`; a thread mention also reads the thread from
Slack. `allowFrom` and `peerBotUserIds` apply as in the other modes.

In an `observe` channel, a `:bug:` reaction from a member of its `allowFrom`
on a human top-level message from another allowed member hands that message to
the agent as a bug report, like a mention. It starts at most once per message:
a mention or the first `:bug:` writes a content-free receipt under
`~/zylos/components/slack/root-handoffs/`, and a retried event, a second
reaction, a removed-and-re-added reaction or a `:bug:` on a root a mention
already handed over finds it and does nothing. A mention is never refused by
it. A reported message gets one delivery attempt; if its outcome is unknown the
log says so and an explicit mention hands it over. Bot and app posts, thread
replies and messages that mention the agent are not reported this way.

A channel's `widgetBot` (`{ "botId": "B…", "userId": "U…" }`) names an in-product
feedback widget's bot. Its top-level "New bug report" posts are the one bot
message that can reach the agent: the From email, read only from its fixed
position after the heading and severity, is looked up with
`users.lookupByEmail`, and the post is dispatched like a `:bug:` report (same
handoff receipt, at most once per message, one delivery attempt) when that user
is a current full member of this workspace (not a guest, external, app user,
bot or deactivated) and is in the channel's `allowFrom`. The widget bot stays the
message's sender ("<name> (widget report)"), and the From email is replaced by
the reporter's mention in the channel log, the history and the agent's text. "New
feedback" posts, other reporters, a failed lookup (logged in one line without
the email) and every other bot message are dropped as before.

Thread context holds the parent plus the newest replies. Replies are read in
pages of 200, up to 5 pages; beyond that the newest replies read are used.
When multiple bots share a workspace, configure `peerBotUserIds` with the other
bots' verified Slack user IDs. Messages addressed only to one of those peers
are ignored before reactions, context reads or agent dispatch. An explicit
mention of this bot still permits an otherwise authorized message. Human
mentions and the original addressing text remain available in task context.

For the Compute Labs pair, SWE owns `C0B7EKUAK33` feedback intake and lists
Reviewer user `U0B7QTWJA8L` as its peer; Reviewer accepts explicit mentions only
inside its configured review channel and lists SWE user `U0B7K6V2LTG` as its
peer. Routing does not itself grant workflow approval authority.

## License

MIT
