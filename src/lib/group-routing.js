import { GROUP_MODE, GROUP_MODE_VALUES, GROUP_POLICY } from './constants.js';
import { isBotMentioned as isExplicitMention } from './mentions.js';

export { isExplicitMention };

// Channel modes: upstream's default-mode values plus the per-channel `observe`
// and `task`.
export const GROUP_MODES = [...GROUP_MODE_VALUES, 'observe', 'task'];

// Group admission applies to every sender. Owner authority for DMs and
// workflow actions does not grant access to another agent's conversations.
export function classifyGroupMessage({ config, event, botUserId, isTaskThread = () => false }) {
  const policy = config.groupPolicy || GROUP_POLICY.ALLOWLIST;
  if (![GROUP_POLICY.OPEN, GROUP_POLICY.ALLOWLIST].includes(policy)) return 'ignore';
  const group = config.groups?.[event.channel];
  if (policy === GROUP_POLICY.ALLOWLIST && !group) return 'ignore';
  if (group?.allowFrom?.length > 0 && !group.allowFrom.includes(event.user)) {
    return 'ignore';
  }

  const mode = group?.mode || config.groupMode || GROUP_MODE.MENTION;
  if (!GROUP_MODES.includes(mode)) return 'ignore';
  const isMention = isExplicitMention(event.text, botUserId);
  const peers = config.peerBotUserIds || [];
  if (!Array.isArray(peers)) return 'ignore';
  if (!isMention && peers.some(id => isExplicitMention(event.text, id))) return 'ignore';
  if (isMention) return 'mention';
  // task: besides mentions, only replies in a thread this bot registered.
  if (mode === 'task') {
    return event.thread_ts && isTaskThread(event.channel, event.thread_ts) ? 'task-thread' : 'ignore';
  }
  // observe: record the message as context for a later mention, never dispatch it.
  return mode === GROUP_MODE.SMART || mode === 'observe' ? mode : 'ignore';
}

// A :bug: from an internal member on a human top-level message in an observe
// channel hands that message to the agent as a bug report.
export const BUG_REACTION = 'bug';

export function isBugReaction({ config, event }) {
  const group = config.groups?.[event?.item?.channel];
  return event?.reaction === BUG_REACTION && event.item.type === 'message'
    && group?.mode === 'observe' && Array.isArray(group.allowFrom) && group.allowFrom.includes(event.user);
}

/** The durable receipt of a top-level message an observe channel handed to the
 * agent: written by a mention, required absent by a :bug: report. */
export const rootHandoffKey = (channel, ts) => `handoff:${channel}:${ts}`;

/** The receipt key of a reported message, or null when it is not a human
 * top-level message (no bot_id or app_id) from an allowed member of that
 * channel that does not mention this bot (a mention reaches the agent itself). */
export function bugReportKey({ config, event, message, botUserId }) {
  const { channel, ts } = event.item;
  const allowFrom = config.groups?.[channel]?.allowFrom || [];
  if (!message || message.ts !== ts || (message.thread_ts && message.thread_ts !== ts)
      || message.bot_id || message.app_id || (message.subtype && message.subtype !== 'file_share')
      || !allowFrom.includes(message.user) || isExplicitMention(message.text, botUserId)) return null;
  return rootHandoffKey(channel, ts);
}
