#!/usr/bin/env node

import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { App } from '@slack/bolt';

dotenv.config({ path: path.join(process.env.HOME, 'zylos/.env') });

import { getConfig, watchConfig, stopWatching, saveConfig, DATA_DIR } from './lib/config.js';
import {
  initClient, createLookupClient, fetchBotIdentity, getBotTeamId, getBotUserId, getClient,
} from './lib/client.js';
import { bugReportKey, classifyGroupMessage, isBugReaction, rootHandoffKey } from './lib/group-routing.js';
import {
  addReaction, removeReaction, downloadFile, getUserName as lookupUserName,
  fetchThread as readThread, sendLongMessage, sendText, slackMessageText,
  slackThreadContextMessages,
} from './lib/message.js';
import { claimEvent, pruneEvents } from './lib/dedup-store.js';
import { isActiveTaskThread, pruneTaskThreads } from './lib/task-thread-store.js';
import { isCurrentFullMember, widgetBugReportEmail, widgetReportText } from './lib/widget-report.js';
import {
  ReceiverQueue, receiverDeliveryTarget, receiverSettingsFromEnv, runReceiver,
} from './lib/receiver.js';
import {
  getMessageDedupKey, isBotMentioned, isBotEvent, shouldIgnoreMessageEvent,
} from './lib/mentions.js';
import { CONNECTION_MODE, DM_POLICY, ENDPOINT_TYPE, SLACK_CHANNEL_TYPE } from './lib/constants.js';
import { createC4MessageSender, createRejectHandler } from './lib/c4-delivery.js';
import { buildEndpoint, parseEndpoint } from './lib/endpoint.js';
import { recordChatType, recordUserDm } from './lib/session-group.js';
import { THREAD_CONTEXT_DEADLINE_MS, THREAD_CONTEXT_REQUEST_TIMEOUT_MS } from './lib/thread-context.js';
import { withTimeout } from './lib/timeout.js';
import { MessageDeduplicator } from './lib/dedup.js';
import { describeMessageFiles, getMediaLimits } from './lib/files.js';
import { escapeRawText } from './lib/current-message-text.js';
import {
  REVIEW_FINDING_ACTION_IDS,
  canUseReviewFindingAction,
  execReviewFindingWorkflow,
  postReviewFindingActionThreadReply,
  respondToAction,
  resolveReviewFindingWorkflowBin,
  reviewFindingActionThreadReplyResponse,
} from './lib/review-finding-actions.js';
import {
  recordReviewFindingAdmission,
  reviewFindingAdmissionSettings,
} from './lib/review-finding-admission.js';

// ── Constants ──

const LOGS_DIR = path.join(DATA_DIR, 'logs');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const TYPING_DIR = path.join(DATA_DIR, 'typing');
const REVIEW_FINDING_ACTION_DIR = path.join(DATA_DIR, 'review-finding-actions');
const RECEIVER_DEDUP_DIR = path.join(DATA_DIR, 'receiver-dedup');
// One content-free receipt per top-level message an observe channel handed to
// the agent (mention or :bug:), kept so a :bug: report starts at most once.
const HANDOFF_DIR = path.join(DATA_DIR, 'root-handoffs');
// Content-free records of the threads scripts/codex-monitor-send.js started;
// in a `task` channel a reply there reaches the agent without a mention.
const TASK_THREADS_DIR = path.join(DATA_DIR, 'task-threads');
const REVIEW_FINDING_WORKFLOW_BIN = resolveReviewFindingWorkflowBin();
const REVIEW_FINDING_WORKFLOW_COMMAND = process.env.REVIEW_FINDING_WORKFLOW_COMMAND
  || 'computelabs-agent-workflow';

const DEDUP_TTL = 5 * 60 * 1000; // 5 minutes
const messageDeduplicator = new MessageDeduplicator({ ttlMs: DEDUP_TTL });

// In-memory chat histories for context
const chatHistories = new Map();

let config = null;
let app = null;
let receiverSettings = null;
let receiverQueue = null;
let reviewFindingAdmission = null;

// ── Startup ──

console.log('[slack] Starting...');
console.log('[slack] Data directory:', DATA_DIR);

config = getConfig();
try {
  reviewFindingAdmission = reviewFindingAdmissionSettings({
    env: process.env,
    config,
    dataDir: DATA_DIR,
    connectionMode: config.connection_mode,
  });
} catch (error) {
  console.error(`[slack] Invalid review finding admission configuration: ${error.message}`);
  process.exit(1);
}

try {
  receiverSettings = receiverSettingsFromEnv();
} catch (error) {
  console.error(`[slack] Invalid receiver configuration: ${error.message}`);
  process.exit(1);
}

if (!config.enabled) {
  console.log('[slack] Component disabled, exiting.');
  process.exit(0);
}

// Validate credentials
const botToken = process.env.SLACK_BOT_TOKEN;
const appToken = process.env.SLACK_APP_TOKEN;
if (!botToken) {
  console.error('[slack] SLACK_BOT_TOKEN not set in .env');
  process.exit(1);
}

if (config.connection_mode === CONNECTION_MODE.SOCKET && !appToken) {
  console.error('[slack] SLACK_APP_TOKEN not set in .env (required for Socket Mode)');
  process.exit(1);
}

// Initialize client
initClient(botToken);
// Thread context is fetched before delivery: use a bounded client (no
// retries, short timeout, rate limits fail at once) so a slow Slack API only
// drops the context instead of stalling the message.
const contextClient = createLookupClient(botToken, { timeoutMs: THREAD_CONTEXT_REQUEST_TIMEOUT_MS });

// Ensure directories exist
[LOGS_DIR, MEDIA_DIR, TYPING_DIR, REVIEW_FINDING_ACTION_DIR].forEach(dir => fs.mkdirSync(dir, { recursive: true }));
pruneTaskThreads(TASK_THREADS_DIR);
if (receiverSettings) {
  fs.mkdirSync(RECEIVER_DEDUP_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(RECEIVER_DEDUP_DIR, 0o700);
  pruneEvents(RECEIVER_DEDUP_DIR);
  receiverQueue = new ReceiverQueue(
    payload => runReceiver(receiverSettings, payload),
    { maxQueue: receiverSettings.maxQueue },
  );
  console.log(`[slack] External receiver enabled: ${receiverSettings.command}`);
}

// c4-receive is resolved from $ZYLOS_DIR (default $HOME/zylos) on every call;
// --session-group is passed only when the installed Core declares it.
const sendToC4 = createC4MessageSender({
  onDelivered: record => {
    console.log(`[slack] Sent to C4: ${record.content.substring(0, 60)}...`);
  },
  // Every outcome is final (never resent). The hourglass is always cleared;
  // the notice (null when Core already stored the message) is posted only for
  // DMs and channel messages that @-mention the bot.
  onRejected: createRejectHandler({
    clearTypingIndicator: clearFailedTypingIndicator,
    postNotice: sendRejectNotice,
  }),
});

// ── Main ──

async function main() {
  // Fetch bot identity
  const bot = await fetchBotIdentity();

  // Build Bolt app options
  const appOpts = {
    token: botToken,
    appToken: config.connection_mode === CONNECTION_MODE.SOCKET ? appToken : undefined,
    socketMode: config.connection_mode === CONNECTION_MODE.SOCKET,
    port: config.connection_mode === CONNECTION_MODE.WEBHOOK ? config.webhook_port : undefined,
  };

  app = new App(appOpts);

  for (const actionId of REVIEW_FINDING_ACTION_IDS) {
    app.action(actionId, handleReviewFindingAction);
  }

  // ── Event: Direct Message ──
  app.event('message', async ({ event, say }) => {
    // The one bot post that may pass: a widget bug report (handleWidgetReport).
    if (event.bot_id) {
      if (widgetBugReportEmail({ config, event })) await handleWidgetReport(event);
      return;
    }
    // Ignore bot messages and subtypes (edits, joins, etc.), except file_share
    if (shouldIgnoreMessageEvent(event)) return;
    if (event.user === getBotUserId()) return;

    const msgKey = getMessageDedupKey(event);
    await messageDeduplicator.run(msgKey, async () => {
      const channelType = event.channel_type; // 'im' for DM, 'channel'/'group' for channels

      if (channelType === SLACK_CHANNEL_TYPE.DIRECT_MESSAGE) {
        await handleDM(event);
      } else {
        recordChatType(event.channel, ENDPOINT_TYPE.GROUP);
        await handleGroupMessage(event, isBotMentioned(event.text, getBotUserId()));
      }
    });
  });

  // ── Event: App Mention (in channels) ──
  app.event('app_mention', async ({ event }) => {
    if (isBotEvent(event) || event.user === getBotUserId()) return;
    // Slack also fires app_mention for replies in a thread where the bot was
    // mentioned before. Without a new explicit mention the message event owns it.
    if (!isBotMentioned(event.text, getBotUserId())) return;

    const msgKey = getMessageDedupKey(event);
    await messageDeduplicator.run(msgKey, async () => {
      recordChatType(event.channel, ENDPOINT_TYPE.GROUP);
      await handleGroupMessage(event, true);
    });
  });

  // ── Event: :bug: reaction (needs the reaction_added event and reactions:read) ──
  app.event('reaction_added', async ({ event }) => handleBugReaction(event));

  // Start the app
  await app.start();
  console.log(`[slack] Running (${config.connection_mode} mode)`);

  // Watch config for hot-reload
  watchConfig((newConfig) => {
    console.log('[slack] Config reloaded');
    config = newConfig;
    if (!newConfig.enabled) {
      console.log('[slack] Component disabled, stopping...');
      shutdown();
    }
  });

  // Cleanup completed dedup entries periodically. Processing entries remain
  // owned by their active handler and are released immediately on failure.
  setInterval(() => messageDeduplicator.cleanup(), 60_000);

  if (receiverSettings) {
    const pruneTimer = setInterval(() => pruneEvents(RECEIVER_DEDUP_DIR), 60 * 60 * 1000);
    pruneTimer.unref?.();
  }

  setInterval(() => pruneTaskThreads(TASK_THREADS_DIR), 60 * 60 * 1000).unref();

  // Typing indicator check (every 2s)
  setInterval(checkTypingDone, 2000);
}

// ── Review Finding Button Handler ──

async function handleReviewFindingAction({ ack, body, respond }) {
  await ack();

  const action = body?.actions?.find(item => REVIEW_FINDING_ACTION_IDS.has(item.action_id));
  if (!action) return;

  const actorId = body?.user?.id || '';
  const channelId = body?.channel?.id || body?.container?.channel_id || '';
  if (!canUseReviewFindingAction(actorId, channelId, config)) {
    console.warn(`[slack] Review finding action rejected for ${actorId || 'unknown'} in ${channelId || 'unknown-channel'}`);
    await respondToAction(respond, {
      response_type: 'ephemeral',
      text: 'You are not configured to approve or reject auto-review findings from this Slack card.',
    });
    return;
  }

  try {
    const admission = reviewFindingAdmission.enabled
      ? recordReviewFindingAdmission({
          directory: reviewFindingAdmission.directory,
          payload: body,
          action,
          policyVersion: reviewFindingAdmission.policyVersion,
          connectionMode: config.connection_mode,
        })
      : null;
    const result = await runReviewFindingWorkflowAction(body, { admissionId: admission?.id });
    const threadReply = reviewFindingActionThreadReplyResponse(result, action);
    if (threadReply) {
      await postReviewFindingActionThreadReply(body, threadReply, sendText);
    }
  } catch (err) {
    console.error('[slack] Review finding action failed:', err.message);
    if (err.stderr) console.error(err.stderr);
    await respondToAction(respond, {
      response_type: 'ephemeral',
      text: `Review finding action failed: ${err.message}`,
    });
  }
}

async function runReviewFindingWorkflowAction(payload, { admissionId } = {}) {
  const payloadFile = path.join(
    REVIEW_FINDING_ACTION_DIR,
    `${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
  fs.writeFileSync(payloadFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });

  const args = [
    REVIEW_FINDING_WORKFLOW_COMMAND,
    'handle-review-finding-action',
    '--agent',
    'cl-zylos-auto-reviewer',
    '--payload-file',
    payloadFile,
  ];
  if (admissionId) args.push('--admission-id', admissionId);

  const stdout = await execReviewFindingWorkflow(REVIEW_FINDING_WORKFLOW_BIN, args, {
    encoding: 'utf8',
    timeout: 120_000,
  });
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new Error(`review finding workflow returned invalid JSON: ${err.message}`);
  }
}

// ── Files ──

// Download a message's files within the configured size/time limits and label
// them for Core (shared by the DM and channel handlers).
function describeFiles(files) {
  const { maxBytes, timeoutMs } = getMediaLimits(config);
  return describeMessageFiles(files, {
    maxBytes,
    download: file => downloadFile(file.url_private_download, file.name, { maxBytes, timeoutMs }),
  });
}

// ── Names ──

// Names go into the agent's text (sender line, context, hints), so they are
// escaped where they are read.
async function getUserName(userId) {
  return escapeRawText(await lookupUserName(userId));
}

// ── Thread Context ──

// Read a thread. `bounded` is for optional context read before delivery: the
// lookup client (no retries, short timeout) and an overall deadline that also
// covers the participants' names, returned as `name`.
const NAME_LOOKUP_TIMEOUT_MS = 2000;
async function fetchThread(channel, threadTs, limit, { bounded = false, ...options } = {}) {
  if (!bounded) return readThread(channel, threadTs, limit, options);
  const read = () => withTimeout((async () => {
    const replies = await readThread(channel, threadTs, limit, { ...options, client: contextClient });
    const names = new Map(await Promise.all([...new Set(replies.map(r => r.user).filter(Boolean))]
      .map(async id => [id, await withTimeout(getUserName(id), NAME_LOOKUP_TIMEOUT_MS, 'user name').catch(() => id)])));
    return replies.map(r => ({ ...r, name: names.get(r.user) ?? 'bot' }));
  })(), THREAD_CONTEXT_DEADLINE_MS, 'thread context');
  // Without the thread's parent the agent answers blind, so one failure is not final.
  try { return await read(); } catch (error) {
    if (error?.code === 'slack_webapi_rate_limited_error') throw error;
    return read();
  }
}

// ── DM Handler ──

async function handleDM(event) {
  const userId = event.user;
  // Remember DM vs group (and the user's DM channel) so a bare id used for a
  // proactive send maps to its session group without an API call.
  recordChatType(event.channel, ENDPOINT_TYPE.DIRECT_MESSAGE);
  recordUserDm(userId, event.channel);
  const ownerUnbound = !config.owner.bound;
  const isOwner = ownerUnbound || userId === config.owner.user_id;

  // Access check
  if (!isOwner) {
    if (config.dmPolicy === DM_POLICY.OWNER) {
      console.log(`[slack] DM rejected (owner-only): ${userId}`);
      return;
    }
    if (config.dmPolicy === DM_POLICY.ALLOWLIST && !config.dmAllowFrom.includes(userId)) {
      console.log(`[slack] DM rejected (not in allowlist): ${userId}`);
      return;
    }
  }

  const text = event.text || '';
  if (!text.trim() && !(event.files?.length > 0)) return;

  // Acknowledge as soon as the message is accepted. User/profile lookup,
  // attachment download, and thread hydration are optional context I/O and
  // must never delay the visible "working" signal.
  await addReaction(event.channel, event.ts, 'hourglass_flowing_sand');
  trackTyping(event.channel, event.ts);

  const userName = await getUserName(userId);

  // Owner auto-binding
  if (ownerUnbound) {
    config.owner = { bound: true, user_id: userId, name: await lookupUserName(userId) };
    saveConfig(config);
    console.log(`[slack] Owner bound: ${userName} (${userId})`);
  }

  // Build message content: file labels, then text
  let { content, fileLine } = await describeFiles(event.files);

  // Slack already escapes user text in event.text.
  if (text) content += text;
  if (!content.trim()) {
    await removeReaction(event.channel, event.ts, 'hourglass_flowing_sand');
    return;
  }

  // Thread context
  let threadContext = '';
  if (event.thread_ts && event.thread_ts !== event.ts) {
    try {
      const replies = await fetchThread(event.channel, event.thread_ts, 6, {
        includeParent: true, bounded: true, before: event.ts,
      });
      const lines = [];
      for (const r of slackThreadContextMessages(replies, event.ts, 5)) {
        lines.push(`${r.name}: ${slackMessageText(r) || '(empty message)'}`);
      }
      if (lines.length > 0) {
        threadContext = `<thread-context>\n${lines.join('\n')}\n</thread-context>\n\n`;
      }
    } catch (err) {
      console.warn('[slack] Failed to fetch thread context:', err.message);
    }
  }

  // Build endpoint
  const endpoint = buildEndpoint(event.channel, ENDPOINT_TYPE.DIRECT_MESSAGE, event.ts, event.thread_ts);

  // Log
  logMessage(event.channel, { from: userName, userId, text: content, ts: event.ts });

  // Format for C4
  const attachmentBlock = fileLine
    ? `\n\n<attachments>\nUser attached file(s). Use the Read tool on each absolute path below to view the contents:${fileLine}\n</attachments>`
    : '';
  const fullContent = `<current-message>\n${threadContext}${content}\n</current-message>${attachmentBlock}`;
  const c4Message = `[Slack DM] ${userName} said: ${fullContent}`;

  const eventKey = event.client_msg_id || `${event.channel}-${event.ts}`;
  await sendToAgent('slack', endpoint, c4Message, eventKey, { hasTypingIndicator: true });
}

// ── Bug Reaction Handler ──

// An internal member's :bug: on a human top-level message in an observe channel
// hands that message to the agent as a report. It starts at most once per
// message: a Slack retry, a second person's :bug:, a remove-and-re-add and a
// root an earlier mention already handed over all meet the same receipt.
async function handleBugReaction(event) {
  if (!isBugReaction({ config, event })) return;
  const { channel, ts } = event.item;
  let message;
  try {
    [message] = await fetchThread(channel, ts, 1, { includeParent: true, maxPages: 1 });
  } catch (error) {
    console.warn(`[slack] :bug: message ${ts} could not be read: ${error.message}`);
    return;
  }
  const key = bugReportKey({ config, event, message, botUserId: getBotUserId() });
  if (!key) return;
  let claimed;
  try {
    claimed = claimEvent(HANDOFF_DIR, key);
  } catch (error) {
    console.error(`[slack] :bug: dedup failed: ${error.message}`);
    return;
  }
  if (!claimed) return;
  console.log(`[slack] :bug: report (ts=${ts})`);
  await handleGroupMessage({ ...message, channel }, true, { bugReportBy: event.user });
}

// ── Widget Bug Report Handler ──

// A "New bug report" from the in-product feedback widget reaches the agent like
// a :bug: report when its From email belongs to a member of the channel's
// allowFrom; at most once per message, through the same handoff receipt.
async function handleWidgetReport(event) {
  const email = widgetBugReportEmail({ config, event });
  if (!email) return;
  let reporter;
  try {
    reporter = (await getClient().users.lookupByEmail({ email })).user;
  } catch (error) {
    console.log(`[slack] widget report ${event.ts} not dispatched: reporter lookup failed (${error.data?.error || error.message})`);
    return;
  }
  if (!isCurrentFullMember(reporter, getBotTeamId()) || !config.groups[event.channel].allowFrom?.includes(reporter.id)) {
    console.log(`[slack] widget report ${event.ts} not dispatched: the reporter is not an allowed member`);
    return;
  }
  let claimed;
  try {
    claimed = claimEvent(HANDOFF_DIR, rootHandoffKey(event.channel, event.ts));
  } catch (error) {
    console.error(`[slack] widget report dedup failed: ${error.message}`);
    return;
  }
  if (!claimed) return;
  console.log(`[slack] widget bug report (ts=${event.ts})`);
  // The widget bot stays the sender; the reporter is carried alongside it, and
  // the From email is replaced by their mention wherever the text goes.
  await handleGroupMessage({ ...event, text: widgetReportText(event, reporter.id) }, true, { widgetReporter: reporter.id });
}

// ── Group Message Handler ──

async function handleGroupMessage(event, isMention = false, { bugReportBy = null, widgetReporter = null } = {}) {
  const channelId = event.channel;
  const userId = event.user;
  // A widget report's sender is the widget bot; its route is the reporter's.
  const route = classifyGroupMessage({
    config, event: widgetReporter ? { ...event, user: widgetReporter } : event, botUserId: getBotUserId(),
    isTaskThread: (channel, threadTs) => isActiveTaskThread(TASK_THREADS_DIR, channel, threadTs),
  });
  if (route === 'ignore') return;
  // A :bug: or widget report wakes the agent for a message observe mode only
  // recorded; a human message that @mentioned the agent has already reached it
  // (a widget post never has: bot posts reach the agent only from here).
  const reported = Boolean(bugReportBy || widgetReporter);
  if (bugReportBy && route !== 'observe') return;
  isMention = route === 'mention' || reported;
  const groupConfig = config.groups?.[channelId];
  const groupName = groupConfig?.name || channelId;
  // Smart mode: receive all but flag non-mentions
  const isSmartNoMention = route === 'smart';
  // Observe mode: record non-mentions as context only; never dispatch them.
  const isObserveOnly = route === 'observe' && !reported;

  // Keep addressing intact so task context identifies the intended recipient.
  const text = (event.text || '').trim();
  if (!text && !(event.files?.length > 0)) return;

  // A mention of a top-level message in an observe channel writes its handoff
  // receipt, so a later :bug: on it does not hand it over again. The receipt
  // never refuses a mention: an explicit mention always reaches the agent.
  if (route === 'mention' && groupConfig?.mode === 'observe' && (!event.thread_ts || event.thread_ts === event.ts)) {
    try {
      claimEvent(HANDOFF_DIR, rootHandoffKey(channelId, event.ts));
    } catch (error) {
      console.error(`[slack] handoff receipt failed: ${error.message}`);
    }
  }

  // Typing indicator (only for messages that require a response). Do this
  // before user/profile lookup, attachment download, or thread hydration.
  if (isMention) {
    await addReaction(event.channel, event.ts, 'hourglass_flowing_sand');
    trackTyping(event.channel, event.ts);
  }

  const userName = widgetReporter ? `${await getUserName(userId)} (widget report)` : await getUserName(userId);

  // Build message content: file labels, then text. An observed message only
  // names its files; nothing is downloaded. describeFiles escapes its labels.
  let content = '';
  let fileLine = '';
  if (event.files?.length > 0) {
    if (isObserveOnly) content = event.files.map(file => `[file: ${(file.name || file.title || file.id || 'file').replace(/[<>]/g, '_')}]\n`).join('');
    else ({ content, fileLine } = await describeFiles(event.files));
  }

  if (text) content += text;
  if (!content.trim() && !fileLine) {
    if (isMention) {
      await removeReaction(event.channel, event.ts, 'hourglass_flowing_sand');
    }
    return;
  }

  // Record in history
  const historyKey = event.thread_ts || channelId;
  if (!chatHistories.has(historyKey)) chatHistories.set(historyKey, []);
  const history = chatHistories.get(historyKey);
  history.push({ from: userName, text: content.substring(0, 500), ts: event.ts });
  const maxHistory = (groupConfig?.historyLimit || config.message.context_messages) * 2;
  if (history.length > maxHistory) history.splice(0, history.length - maxHistory);

  if (isObserveOnly) {
    logMessage(channelId, { from: userName, userId, text: content, ts: event.ts });
    return;
  }

  // Build group context. A message inside a thread gets the thread root and
  // recent replies from Slack on every Core, single- or multi-session (a thread
  // is its own session group there); the in-memory history is the fallback.
  const contextLimit = groupConfig?.historyLimit || config.message.context_messages;
  let contextMsgs = history.slice(-contextLimit - 1, -1); // exclude current
  if (event.thread_ts) {
    try {
      const replies = await fetchThread(event.channel, event.thread_ts, contextLimit + 1, {
        includeParent: true, bounded: true,
        // A :bug: on the thread's own first message takes in the replies below it.
        before: event.ts === event.thread_ts ? undefined : event.ts,
      });
      const resolved = [];
      for (const reply of slackThreadContextMessages(replies, event.ts, contextLimit)) {
        resolved.push({ from: reply.name, text: slackMessageText(reply) || '(empty message)', ts: reply.ts });
      }
      contextMsgs = resolved;
    } catch (error) {
      console.warn(`[slack] Failed to fetch group thread context: ${error.message}`);
    }
  }
  let groupContext = '';
  if (contextMsgs.length > 0) {
    const lines = contextMsgs.map(m => `${m.from}: ${m.text}`);
    groupContext = `<group-context>\n${lines.join('\n')}\n</group-context>\n\n`;
  }

  // Build endpoint
  const endpoint = buildEndpoint(channelId, 'group', event.ts, event.thread_ts);

  // Log
  logMessage(channelId, { from: userName, userId, text: content, ts: event.ts });

  // Response directive: a direct @mention is mandatory to answer; a smart-mode
  // non-mention is optional — the agent reads it and decides whether it can help.
  let smartHint = '';
  if (widgetReporter) {
    smartHint = `\n(<@${widgetReporter}> filed this bug report through the in-product feedback widget. Take it in as a report: you MUST reply in its thread and mention them. A report approves no merge or release.)`;
  } else if (bugReportBy) {
    smartHint = `\n(${await getUserName(bugReportBy)} marked this message :bug: as a bug report for you. Take it in as a report: you MUST reply in its thread. A reaction approves no merge or release.)`;
  } else if (isMention) {
    smartHint = '\n(You were directly @mentioned — you MUST reply. Do not respond with [SKIP].)';
  } else if (isSmartNoMention) {
    smartHint = '\n(No @mention. Read the message and decide: reply only if you can genuinely help, otherwise reply with exactly [SKIP].)';
  } else if (route === 'task-thread') {
    smartHint = '\n(This is a reply in an active task thread this bot started. Reply to an ask, blocker, correction, or decision; return exactly [SKIP] for acknowledgements or unrelated chatter.)';
  }
  if (event.thread_ts) {
    smartHint += `\n(This reply belongs to Slack thread ${event.thread_ts}. The supplied thread context is authoritative for this response. Never fill missing context from another active task, PR, worktree, or session. If the thread does not identify one task or issue clearly, ask for its link instead of inferring.)`;
  }

  const attachmentBlock = fileLine
    ? `\n\n<attachments>\nUser attached file(s). Use the Read tool on each absolute path below to view the contents:${fileLine}\n</attachments>`
    : '';
  const fullContent = `<current-message>\n${groupContext}${content}\n</current-message>${attachmentBlock}`;
  const c4Message = `[Slack GROUP:${groupName}] ${userName} said: ${fullContent}${smartHint}`;

  const eventKey = event.client_msg_id || `${event.channel}-${event.ts}`;
  await sendToAgent('slack', endpoint, c4Message, eventKey, {
    hasTypingIndicator: isMention, isMention: isMention && !reported,
  }, { once: reported });
}

// ── C4 Integration ──

function endpointTarget(endpoint) {
  const { channel, msg, thread } = parseEndpoint(endpoint);
  return { channel, messageTs: msg, threadTs: thread || msg };
}

function completeTyping(endpoint) {
  const { channel, messageTs } = endpointTarget(endpoint);
  if (!channel || !messageTs) return;
  removeReaction(channel, messageTs, 'hourglass_flowing_sand').catch(() => {});
  typingTrackers.delete(`${channel}-${messageTs}`);
}

// Hand one formatted message to C4, or to the external receiver when one is
// configured. `isMention` decides whether a rejection is told to the user.
// `once`: a claimed report. Its receipt is already written, so nothing hands it
// over again; the log says so when Core did not take it.
async function sendToAgent(source, endpoint, content, eventKey, { hasTypingIndicator = false, isMention = false } = {}, { once = false } = {}) {
  if (!receiverSettings) {
    const { channel, msg: ts, thread: threadTs, type: messageType } = parseEndpoint(endpoint);
    const { outcome, exit } = await sendToC4({
      msgId: `${channel}-${ts}`, source, endpoint, content,
      channel, ts, threadTs, hasTypingIndicator, isMention, messageType,
    });
    if (once && outcome !== 'sent' && outcome !== 'stored') {
      console.warn(`[slack] A claimed report may not have reached the agent (exit ${exit ?? 'unknown'}); it is not sent again. An explicit mention hands it over.`);
    }
    return;
  }

  let claimed = false;
  try {
    claimed = claimEvent(RECEIVER_DEDUP_DIR, eventKey);
  } catch (error) {
    console.error(`[slack] Receiver dedup failed: ${error.message}`);
    completeTyping(endpoint);
    return;
  }
  if (!claimed) {
    console.log(`[slack] Receiver duplicate ignored: ${eventKey}`);
    completeTyping(endpoint);
    return;
  }

  let deliveryTarget;
  try {
    deliveryTarget = receiverDeliveryTarget(endpointTarget(endpoint), config);
  } catch (error) {
    console.error(`[slack] Receiver response routing failed: ${error.message}`);
    completeTyping(endpoint);
    return;
  }

  // Not awaited: a run may take minutes and must not hold the Slack event.
  receiverQueue.enqueue({ source, endpoint, content })
    .then(async output => {
      if (!output || output === '[SKIP]') return;
      await sendLongMessage(deliveryTarget.channel, `${deliveryTarget.prefix}${output}`, {
        thread_ts: deliveryTarget.threadTs,
        useMarkdown: config.message?.useMarkdown ?? true,
      });
    })
    .catch(error => {
      console.error(`[slack] Receiver failed: ${error.message}`);
      if (receiverSettings.failureMention) {
        const notice = `${deliveryTarget.prefix}<@${receiverSettings.failureMention}> Automated read-only triage failed (${error.message}). Please handle this message manually.`;
        sendText(deliveryTarget.channel, notice, { thread_ts: deliveryTarget.threadTs }).catch(sendError => {
          console.error(`[slack] Receiver failure notice failed: ${sendError.message}`);
        });
      }
    })
    .finally(() => completeTyping(endpoint));
}

/**
 * Tell the user the agent will not answer this message (TRY_LATER /
 * MAYBE_LOST). Posted where a reply would go: the message's thread, as
 * scripts/send.js does. Only called for DMs and @-mentions
 * (shouldPostRejectNotice).
 */
async function sendRejectNotice(record, notice) {
  if (!record.channel) return;
  try {
    await sendText(record.channel, notice, { thread_ts: record.threadTs || record.ts });
  } catch (err) {
    console.error(`[slack] Reject notice for ${record.msgId} failed: ${err.message}`);
  }
}

async function clearFailedTypingIndicator(record) {
  if (!record.hasTypingIndicator || !record.channel || !record.ts) return;
  typingTrackers.delete(`${record.channel}-${record.ts}`);
  try {
    await removeReaction(record.channel, record.ts, 'hourglass_flowing_sand');
  } catch (error) {
    console.warn(`[slack] Failed to clear typing indicator for ${record.msgId}: ${error.message}`);
  }
}

// ── Typing Indicator ──

const typingTrackers = new Map(); // key: "channel-ts" -> { channel, ts, startTime }

function trackTyping(channel, ts) {
  const key = `${channel}-${ts}`;
  typingTrackers.set(key, { channel, ts, startTime: Date.now() });
}

function checkTypingDone() {
  const now = Date.now();
  for (const [key, tracker] of typingTrackers) {
    // Check for .done file
    const doneFile = path.join(TYPING_DIR, `${key}.done`);
    if (fs.existsSync(doneFile)) {
      removeReaction(tracker.channel, tracker.ts, 'hourglass_flowing_sand');
      typingTrackers.delete(key);
      try { fs.unlinkSync(doneFile); } catch {}
      continue;
    }

    // Timeout after 120s
    if (now - tracker.startTime > 120_000) {
      removeReaction(tracker.channel, tracker.ts, 'hourglass_flowing_sand');
      typingTrackers.delete(key);
    }
  }
}

// ── Helpers ──

function logMessage(channelId, entry) {
  if (process.env.SLACK_MESSAGE_LOGGING === 'disabled') return;
  const logFile = path.join(LOGS_DIR, `${channelId}.log`);
  const line = JSON.stringify({ ...entry, time: new Date().toISOString() });
  fs.appendFileSync(logFile, line + '\n');
}

// ── Graceful Shutdown ──

function shutdown() {
  console.log('[slack] Shutting down...');
  stopWatching();

  // Remove all typing indicators
  for (const [, tracker] of typingTrackers) {
    removeReaction(tracker.channel, tracker.ts, 'hourglass_flowing_sand').catch(() => {});
  }

  if (app) {
    app.stop().then(() => process.exit(0)).catch(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch(err => {
  console.error('[slack] Fatal error:', err);
  process.exit(1);
});
