import { GROUP_MODE, GROUP_MODE_VALUES, GROUP_POLICY } from './constants.js';
import { isBotMentioned as isExplicitMention } from './mentions.js';

export { isExplicitMention };

// Channel modes: upstream's default-mode values plus the per-channel `observe`.
export const GROUP_MODES = [...GROUP_MODE_VALUES, 'observe'];

// Group admission applies to every sender. Owner authority for DMs and
// workflow actions does not grant access to another agent's conversations.
export function classifyGroupMessage({ config, event, botUserId }) {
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
  // observe: record the message as context for a later mention, never dispatch it.
  return mode === GROUP_MODE.SMART || mode === 'observe' ? mode : 'ignore';
}
