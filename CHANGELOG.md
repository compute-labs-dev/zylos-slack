# Changelog

## Unreleased

- Add the per-channel `task` mode: explicit bot mentions, and replies of allowed
  senders inside an unexpired thread the bot registered, reach the agent. Every
  other message is dropped before any lookup or model call.
- Add `scripts/codex-monitor-send.js`, which posts as the bot and records the new
  thread without its content (30 days by default, 90 at most), and
  `scripts/codex-monitor-adopt-thread.js`, which registers one named older thread
  after checking its author.
- Reactivate the Compute Labs Codex profile in `task` mode. `smart` stays forbidden
  for it. The other modes and the Zylos agents' messages are unchanged.

## 0.2.0-cl.1 (2026-12-30)

Compute Labs fork rebased onto upstream 0.2.0, plus upstream's escaping of
user-supplied text (zylos-ai/zylos-slack#19). Every feature of fork 0.1.7 is
kept; the fork's own history is below.

### Where the fork differs from upstream 0.2.0

- Channel admission has no owner bypass, supports `peerBotUserIds` and the
  per-channel `observe` mode. `groupMode` is the default for channels without
  their own `mode`. `admin.js set-group-mode` takes `<mode>` (default) or
  `<channel_id> <mode>` (one channel).
- Channel text keeps Slack's raw `<@U…>` addressing instead of `@name`.
- A channel thread message carries the thread's parent and newest replies as
  `<group-context>` on every Core, with attachment and Block Kit text.
- The hourglass is added before name lookup, downloads and thread reads.
- `:bug:` and widget reports, review-finding buttons and the external receiver.
- A claimed report that Core did not take is logged; nobody is asked to send
  it again.
- A failed `c4-receive` is logged by exit code or signal. Upstream logs the
  whole command line, message text included.
- In thread context, Slack's own mention and link markup is not escaped.

### Changed for an existing 0.1.7 install

- A message whose `c4-receive` call timed out or crashed is no longer sent a
  second time (it could arrive twice). In a DM or after an @mention the bot
  says so in the thread; only a `c4-receive` that never started is retried.
- Thread context is read with a 3s limit per request and 5s per try, at most twice
  (once when Slack limits the rate), and no longer includes replies written after the current message.
  On failure a channel message falls back to the in-memory history, and a DM
  goes without context.
- File downloads stop at 50 MB and 30 seconds (`media` in config.json).
- Events marked `bot_profile` or `display_as_bot` are ignored like `bot_id`.
- `c4-receive` is resolved from `$ZYLOS_DIR` when it is set.

## Compute Labs fork history before the rebase

These versions were numbered independently of upstream's 0.1.2 and 0.1.3.

### Fork 0.1.7 (2026-11-20)

- Add widget bug reports: with a channel's `widgetBot` configured, a top-level
  "New bug report" from that bot whose From email resolves (`users.lookupByEmail`,
  needs `users:read.email`) to a current full member of this workspace who is in
  the channel's `allowFrom` is handed to the agent at most once like a `:bug:`
  report (same receipt, one C4 attempt), screenshot included. The widget bot
  stays the sender ("<name> (widget report)"); the From email is replaced by the
  reporter's mention in the log, history and agent text. Every other bot post is
  still dropped.

### Fork 0.1.6 (2026-11-20)

- Add `:bug:` reports in `observe` channels: an allowed member's `:bug:`
  reaction on a human top-level message from an allowed member dispatches that
  message to the agent at most once. A durable receipt per top-level message
  (`components/slack/root-handoffs/`) is written by a mention and by a `:bug:`
  report; a `:bug:` is refused when it exists, a mention never is. A claimed
  report gets exactly one C4 attempt (one log line if its outcome is unknown);
  ordinary messages keep their retry. Needs the `reaction_added` bot event and
  the `reactions:read` scope.

### Fork 0.1.5 (2026-10-17)

- Fix: thread context showed only the oldest replies. `fetchThread` now pages
  through `conversations.replies` (200 per page, at most 5 pages) and keeps the
  parent plus the newest replies, so long threads reach the agent with their
  latest messages.
- Add `observe` channel mode: allowed non-mention messages are recorded as
  channel/thread context but never dispatched; explicit @mentions are dispatched
  with that context. `admin.js add-group` accepts it and the new
  `set-group-mode` command switches an existing channel.

### Fork 0.1.4 (2026-08-26)

- Add the hourglass reaction immediately after access and empty-message checks,
  before user lookup, attachment download, or thread-context requests, so slow
  optional Slack I/O cannot make the agent appear offline.
- Keep the thread parent and authoritative thread-only response contract from
  0.1.3 available to every deployed Compute Labs Slack agent.

- Retire the Compute Labs background Codex monitor profile. It now defaults to
  disabled and mention-only so ordinary channel conversation cannot launch a
  triage run or receive an automated reply.
- Preserve the exact finding identity for Slack thread replies by reading the
  parent message's top-level text, attachment fallback, or Block Kit text.
- Make thread context authoritative for read-only triage so a reply cannot
  borrow an unrelated foreground task when the user's message is brief.
- Make ephemeral triage tool-free and ignore ambient Codex config/rules. Also
  remove Slack, GitHub, Jira, and provider credentials from its environment;
  it uses isolated HOME/CODEX_HOME directories that expose only its Codex auth.

### Fork 0.1.2 (2026-05-28)

- Fix: tagged @mentions were silently dropped after a Socket Mode reconnect. The `message` handler now detects mentions itself (app_mention event delivery is unreliable across reconnects) instead of deferring to `app_mention`; both paths share a `mention-<channel>-<ts>` dedup key for exactly-once handling.
- Fix: file uploads (`subtype: file_share`) were dropped by the subtype guard — they now pass through, and attachments are wrapped in an `<attachments>` block instructing the agent to Read each local path.
- Add: explicit response directive — a direct @mention is mandatory to answer; a smart-mode non-mention is optional (reply `[SKIP]` if not relevant).
- Add: tolerate Slack's piped `<@U123|name>` mention form; ignore `app_mention` thread-reply re-fires that carry no new mention.

## 0.2.0 (2026-11-17)

### Summary

- **Multi-session zylos-core support.** Each DM, channel and channel thread is
  routed to its own Core session group; older Cores keep the 0.1.3 behavior.
  Proactive sends map bare conversation and user ids to the same groups.
- **File attachments are now delivered.** Messages with files (Slack
  `file_share`) reach Core with their downloads, bounded by
  `media.max_download_size_mb` (default 50) and
  `media.download_timeout_seconds` (default 30).
- **Other bots' messages and uploads are ignored**, including when they
  @-mention this bot.
- **Action needed when upgrading:** add the group DM scopes and event and
  reinstall the Slack app (see "Upgrade notes").
- **Known limitation:** a thread reply that is also sent to the channel
  (`thread_broadcast`) is still not delivered (zylos-ai/zylos-slack#14).

### Upgrade notes

Slack applies added scopes and event subscriptions only after the app is
**reinstalled** to the workspace.

- **Group DMs (mpim) are new requirements.** Apps set up from the 0.1.x README
  lack the `mpim:history` and `mpim:read` scopes and the `message.mpim` bot
  event. Add them (README, "Create Slack App" and "Enable Events") and
  reinstall the app. Without them the bot never receives group DM messages, and
  a proactive send to a bare group DM id fails its lookup with `missing_scope`.
- **Proactive send to a bare conversation id** (`C…`/`G…`/`D…` without
  `|type:`) that the service has not received a message from yet looks up the
  conversation type with Slack `conversations.info`. That call needs the read
  scope of the conversation's own type: `channels:read` (public channel),
  `groups:read` (private channel), `im:read` (DM) or `mpim:read` (group DM).
  The first three have been in the README since 0.1.0, so an app set up from
  it only lacks `mpim:read`. If the lookup still fails with `missing_scope`,
  the app was configured with fewer scopes than the README lists: add the
  scope for that conversation type and reinstall. Until then the id cannot be
  mapped to a session group and Core does not send the message.

### Added

- **Session groups for multi-session zylos-core.** Each inbound message is
  passed to `c4-receive` with `--session-group`, derived only from its endpoint:
  `dm-<channel>` for DMs (threads inside a DM are not split), `group-<channel>`
  for top-level messages in channels, private channels and group DMs, and
  `group-<channel>:topic-<thread_ts>` for channel messages inside a thread. Core
  adds the `slack:` namespace. The rules are fixed: group names are Core's
  memory keys. Ids are used verbatim; an endpoint that cannot be mapped is not
  sent and the user is asked to try again later (never the overall group). The
  option is passed only when the installed Core lists it in
  `c4-receive-options.json` (re-read on every message); on older Cores no session
  group is derived at all and channel thread messages get no Slack thread
  fetch, so they receive the same arguments, including `--content`, as before
  (`src/lib/session-group.js`, `src/lib/c4-delivery.js`, `src/lib/endpoint.js`).
  Exceptions, listed under "Changed": a DM thread message is sent without its
  `<thread-context>` block when the Slack fetch fails or takes over 5s, and
  c4-receive runs with `process.execPath`.
- `scripts/session-group.js <endpoint>` prints the session group for an
  endpoint (exit 0), or exits 1 with empty stdout for bad input or a failed
  lookup. Core uses it to check which thread owns an outbound address. A bare
  conversation id maps to `dm-<id>` or `group-<id>` (never a thread group); its
  type comes from a local cache (`~/zylos/components/slack/chat-type-cache.json`,
  written for every inbound message and after each successful lookup) or, on a
  miss, from Slack `conversations.info`. The id prefix is never used to guess
  DM vs channel.
- Proactive DM to a user id: a bare `U…`/`W…` endpoint is sent to the user's DM
  with the bot (`conversations.open`, also needed for file uploads) and maps to
  `dm-<D…>`, the same session group as that user's inbound DMs. Inbound DMs
  record the user's DM channel in the cache.
- On a multi-session Core, channel thread messages carry a `<thread-context>`
  block with the thread's root message and the most recent earlier replies
  (`conversations.replies`), because each thread is its own session group. If
  the call fails or takes longer than 5s, the in-memory channel history is used
  as before. Older Cores (no `--session-group`) keep the 0.1.3 content: the
  in-memory `<group-context>`, with no thread fetch. Known limitation: pages are
  read from the oldest end, up to 1000 messages, so in a longer thread the
  newest replies may be missing.
- Lookups run on a separate Web API client with no retries and fail
  rate-limited calls at once, with a 3s timeout (Core's runner kills the
  session-group query at 5s).
- README lists the `message.mpim` event and the `mpim:history` / `mpim:read`
  scopes; group DMs were already handled as channels but an app configured from
  the README never received them.

### Changed

These also apply on older Cores:

- A `c4-receive` call that exceeds the 35s timeout is killed and treated as an
  unknown outcome: the user is told the message may not have arrived (DMs and
  @-mentions only) and it is not resent. Previously timeouts, crashes and most rejections were retried
  once, which could deliver a message Core had already stored twice.
- Only a `c4-receive` that could not be started is retried (once, after 2s).
  Rejections are classified by `error.persisted`: stored (nothing sent to the
  user, hourglass cleared), not stored ("Sorry, I couldn't take this message
  right now. Please try again later."), or uncertain ("Sorry, this message may
  not have reached me. If you don't get a reply in a few minutes, please send it
  again."). The notice is posted in the message's thread, and only for
  messages addressed to the bot: every DM, and channel, private channel or group
  DM (mpim) messages that @-mention the bot. A smart-mode message without an
  @mention gets no notice; its outcome is still final and logged. Core's raw
  error text only goes to the log.
- Every delivery outcome is final for the event deduplicator, so an equivalent
  Slack event (`message` + `app_mention` for one message) can no longer deliver
  the same message again after a failed attempt.
- Only an explicit `{ "ok": true }` on a clean exit counts as delivered; any
  other output is an unknown outcome (not resent).
- Thread context (channel threads, and the existing DM thread context) is
  fetched on that bounded client (3s per call, no retries, rate limits fail at
  once) and given up after 5s overall, so a slow or rate-limited Slack API no
  longer delays the hourglass and delivery (previously up to the SDK's 10
  retries). In that case the DM message is delivered without its
  `<thread-context>` block, as it already was when the call failed.
- `scripts/send.js` refuses a user id with a type other than DM
  (`U…|type:group`), as `scripts/session-group.js` does, instead of sending to
  the user's DM.
- `c4-receive` is resolved from `$ZYLOS_DIR` (default `$HOME/zylos`) and run with
  the current Node binary (`process.execPath`) instead of `node` from `PATH`.
- `buildEndpoint` / `parseEndpoint` moved to `src/lib/endpoint.js`; the endpoint
  format is unchanged.

### Fixed

- `scripts/send.js` no longer writes a `<channel>-undefined.done` typing file for
  a proactive send without `msg:`.
- Messages a user posts with a file attached (Slack subtype `file_share`, with
  or without text) are now delivered; 0.1.x dropped them with every other
  subtype, so DM and channel file uploads never reached Core. Their text is
  delivered and the files go through the existing download path
  (`[file: name]` / `[image: name]` plus a `---- file:` line). All other
  subtypes (edits, deletions, joins, bot messages, ...) are still ignored, and
  a `message` or `app_mention` event marked as from a bot (`bot_id`,
  `bot_profile` or `display_as_bot`) is ignored whatever its subtype, so
  another bot that @-mentions this one is not delivered and its files are not
  downloaded.
- Inbound file downloads are bounded: a file over `media.max_download_size_mb`
  (default 50, as in the wecom component), by Slack's file size before
  fetching or by the bytes received, is not saved and is listed as
  `[file: name (too large)]`. A download is aborted after
  `media.download_timeout_seconds` (default 30) and, like any other failed
  download, listed as `[file: name (download failed)]`, in DMs and channels
  (a channel file whose download failed used to be left out). A refused
  response (over the declared size, or not OK) has its body released at once
  instead of holding the connection until the timeout.

## 0.1.3 (2026-09-08)

### Added

- Centralize Slack configuration and message-type values as immutable enum-like constants
- Add an explicit `groupMode` default (`mention`) with CLI configuration and upgrade migration
- Add regression coverage for configuration constants and group access policies

### Changed

- Keep Slack-to-C4 retry state in memory only; delivery is not resumed after a component restart

### Fixed

- Enforce `groupPolicy=disabled` for every channel sender, including the owner
- Track deduplication as `processing`/`done`, release failed keys, and let waiting equivalent events retry
- Treat only an explicit C4 `{ "ok": true }` response as successful delivery
- Classify C4 failures so permanent input errors stop immediately while transient and invalid responses receive a bounded in-process retry

### Security

- Refresh production dependency resolutions to remove all findings from `npm audit --omit=dev`

## 0.1.2 (2026-09-02)

- Fix mention-mode channels responding to unmentioned owner messages
- Preserve Slack mentions as readable `@display-name` text instead of deleting them
- Deduplicate overlapping `message` and `app_mention` events for the same Slack message

## 0.1.1 (2026-03-20)

- Remove SLACK_SIGNING_SECRET (not needed for Socket Mode connection)

## 0.1.0 (2026-03-04)

- Initial release
- Socket Mode and webhook connection support
- DM and channel message receiving via Slack Events API
- Message sending via Slack Web API (text, markdown, files)
- DM access control (owner/allowlist/open)
- Channel access control (disabled/allowlist/open) with per-channel config
- Smart and mention modes for channels
- Typing indicator (hourglass reaction)
- Thread support (context and replies)
- Media download and upload (images, files)
- Admin CLI for configuration management
- Hot-reload config via file watcher
- Message deduplication (5-min TTL)
- Chat history context for channels
- Message logging per channel
