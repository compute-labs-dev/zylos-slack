import fs from 'fs';
import path from 'path';
import { getClient } from './client.js';
import { DATA_DIR } from './config.js';
import { escapeSlackMarkupText } from './current-message-text.js';
import { discardBody, getMediaLimits, readBodyWithinLimit } from './files.js';
import { compareSlackTs } from './thread-context.js';

const MEDIA_DIR = path.join(DATA_DIR, 'media');

/**
 * Send a text message to a Slack channel.
 * @param {string} channel - Channel ID
 * @param {string} text - Message text
 * @param {object} opts - { thread_ts, reply_broadcast }
 * @returns {object} Slack API response
 */
export async function sendText(channel, text, opts = {}) {
  const client = getClient();
  const params = {
    channel,
    text,
  };
  if (opts.thread_ts) params.thread_ts = opts.thread_ts;
  if (opts.reply_broadcast) params.reply_broadcast = true;

  return client.chat.postMessage(params);
}

/**
 * Send a markdown-formatted message using Slack blocks.
 * @param {string} channel - Channel ID
 * @param {string} markdown - Markdown text (Slack mrkdwn)
 * @param {object} opts - { thread_ts }
 * @returns {object} Slack API response
 */
export async function sendMarkdown(channel, markdown, opts = {}) {
  const client = getClient();
  const params = {
    channel,
    text: markdown, // fallback for notifications
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: markdown.substring(0, 3000), // Slack block text limit
        }
      }
    ],
  };
  if (opts.thread_ts) params.thread_ts = opts.thread_ts;

  return client.chat.postMessage(params);
}

/**
 * Send a long message, chunking if necessary.
 * Slack limit: ~4000 chars for text, 3000 for mrkdwn blocks.
 * @param {string} channel - Channel ID
 * @param {string} text - Full message text
 * @param {object} opts - { thread_ts, useMarkdown, alwaysBlocks, onFirst }; alwaysBlocks
 *   sends every markdown chunk as an mrkdwn block, not only those that need one;
 *   onFirst gets the first chunk's response before the next one is sent
 * @returns {object} Slack API response of the first chunk
 */
export async function sendLongMessage(channel, text, opts = {}) {
  const maxLen = opts.useMarkdown ? 2800 : 3800;
  const chunks = splitMessage(text, maxLen);
  let lastTs = opts.thread_ts;
  let first = null;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const sendOpts = {};
    if (lastTs) sendOpts.thread_ts = lastTs;

    let res;
    if (opts.useMarkdown && (opts.alwaysBlocks || hasMarkdown(chunk))) {
      res = await sendMarkdown(channel, chunk, sendOpts);
    } else {
      res = await sendText(channel, chunk, sendOpts);
    }

    if (!first) {
      first = res;
      opts.onFirst?.(res);
    }

    // For DMs, use the first message's ts as thread for subsequent chunks
    if (i === 0 && !lastTs && res.ts) {
      lastTs = res.ts;
    }
  }
  return first;
}

/**
 * Upload and send an image file.
 */
export async function sendImage(channel, filePath, opts = {}) {
  const client = getClient();
  const fileStream = fs.createReadStream(filePath);
  const filename = path.basename(filePath);

  const res = await client.filesUploadV2({
    channel_id: channel,
    file: fileStream,
    filename,
    thread_ts: opts.thread_ts,
  });
  return res;
}

/**
 * Upload and send a file.
 */
export async function sendFile(channel, filePath, opts = {}) {
  const client = getClient();
  const fileStream = fs.createReadStream(filePath);
  const filename = path.basename(filePath);

  const res = await client.filesUploadV2({
    channel_id: channel,
    file: fileStream,
    filename,
    thread_ts: opts.thread_ts,
  });
  return res;
}

/**
 * Download a Slack file to local media directory.
 * The whole download (headers and body) is aborted after timeoutMs, and a
 * body over maxBytes fails with FileTooLargeError before it is written.
 * @param {string} url - Slack file URL (url_private_download)
 * @param {string} filename - Original filename
 * @param {object} opts - { maxBytes, timeoutMs, fetchImpl }
 * @returns {string} Local file path
 */
export async function downloadFile(url, filename, {
  maxBytes = getMediaLimits().maxBytes,
  timeoutMs = getMediaLimits().timeoutMs,
  fetchImpl = fetch,
} = {}) {
  if (!url) throw new Error('File has no download URL');
  const sanitized = (filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const localName = `slack-${timestamp}-${sanitized}`;
  const savePath = path.join(MEDIA_DIR, localName);

  // Verify path doesn't escape media dir
  const resolved = path.resolve(savePath);
  if (!resolved.startsWith(path.resolve(MEDIA_DIR))) {
    throw new Error('Path traversal detected');
  }

  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    await discardBody(response);
    throw new Error(`Download failed: ${response.status}`);
  }

  const buffer = await readBodyWithinLimit(response, maxBytes);
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.writeFileSync(savePath, buffer);

  return savePath;
}

/**
 * Add a reaction (emoji) to a message.
 */
export async function addReaction(channel, timestamp, emoji) {
  const client = getClient();
  try {
    await client.reactions.add({ channel, timestamp, name: emoji });
  } catch (err) {
    if (!err.data?.error?.includes('already_reacted')) {
      console.warn('[slack] Failed to add reaction:', err.message);
    }
  }
}

/**
 * Remove a reaction from a message.
 */
export async function removeReaction(channel, timestamp, emoji) {
  const client = getClient();
  try {
    await client.reactions.remove({ channel, timestamp, name: emoji });
  } catch (err) {
    // Ignore if reaction not found
  }
}

/**
 * Fetch recent messages from a channel for context.
 * @param {string} channel - Channel ID
 * @param {number} limit - Max messages to fetch
 * @param {string} [latest] - Latest timestamp bound
 * @returns {Array} Messages array (oldest first)
 */
export async function fetchHistory(channel, limit = 10, latest) {
  const client = getClient();
  const params = { channel, limit };
  if (latest) params.latest = latest;

  const res = await client.conversations.history(params);
  return (res.messages || []).reverse(); // oldest first
}

const THREAD_PAGE_SIZE = 200;
const THREAD_MAX_PAGES = 5;

/**
 * Fetch the newest `limit` replies of a thread (oldest first), optionally
 * preceded by the parent. conversations.replies pages oldest-first, so read
 * every page (bounded) and keep only the tail; a single page would return the
 * oldest replies and hide the newest ones in long threads.
 * @param {object} [opts]
 * @param {boolean} [opts.includeParent] - keep the parent as the first item
 * @param {number} [opts.maxPages]
 * @param {string} [opts.before] - leave out replies from this ts on
 * @param {object} [opts.client] - WebClient to use (default: the main client)
 */
export async function fetchThread(channel, threadTs, limit = 10, {
  includeParent = false,
  maxPages = THREAD_MAX_PAGES,
  before,
  client = getClient(),
} = {}) {
  const keep = Math.max(1, Number.parseInt(limit, 10) || 1);
  let parent = null;
  let replies = [];
  let cursor = '';
  let pages = 0;
  do {
    const params = { channel, ts: threadTs, limit: THREAD_PAGE_SIZE };
    if (cursor) params.cursor = cursor;
    const res = await client.conversations.replies(params);
    pages += 1;
    for (const message of res.messages || []) {
      // Slack may repeat the parent at the top of every page.
      if (message.ts === threadTs) parent ??= message;
      else if (!before || compareSlackTs(message.ts, before) < 0) replies.push(message);
    }
    if (replies.length > keep) replies = replies.slice(-keep);
    cursor = res.response_metadata?.next_cursor || '';
  } while (cursor && pages < maxPages);
  if (cursor) {
    console.warn(`[slack] Thread ${threadTs} exceeds ${maxPages} reply pages; context uses the newest replies read`);
  }
  return includeParent && parent ? [parent, ...replies] : replies;
}

function slackBlockText(block) {
  if (!block || typeof block !== 'object') return '';
  const values = [];
  if (typeof block.text === 'string') values.push(block.text);
  if (typeof block.text?.text === 'string') values.push(block.text.text);
  for (const field of block.fields || []) {
    if (typeof field === 'string') values.push(field);
    else if (typeof field?.text === 'string') values.push(field.text);
  }
  for (const element of block.elements || []) {
    if (typeof element?.text === 'string') values.push(element.text);
    else if (typeof element?.text?.text === 'string') values.push(element.text.text);
  }
  return values.map(value => value.trim()).filter(Boolean).join(' ');
}

/**
 * Return the human-readable identity of a Slack message. Block Kit attachment
 * messages can have an empty top-level `text`, so thread consumers must fall
 * back to attachment fallback/blocks instead of losing the parent finding.
 * Escaped for the agent's text; Slack mentions and links are kept.
 */
export function slackMessageText(message = {}) {
  return escapeSlackMarkupText(rawSlackMessageText(message));
}

function rawSlackMessageText(message) {
  const topLevel = String(message.text || '').trim();
  if (topLevel) return topLevel;

  for (const attachment of message.attachments || []) {
    const fallback = String(attachment?.fallback || '').trim();
    if (fallback) return fallback;
    const attachmentText = (attachment?.blocks || [])
      .map(slackBlockText)
      .filter(Boolean)
      .join(' ')
      .trim();
    if (attachmentText) return attachmentText;
  }

  const blockText = (message.blocks || [])
    .map(slackBlockText)
    .filter(Boolean)
    .join(' ')
    .trim();
  if (blockText) return blockText;
  if ((message.files || []).length > 0) return '(media)';
  return '';
}

/**
 * Keep the thread parent (the authoritative task/finding identity) plus the
 * newest replies that fit in the context budget. Slack returns the parent as
 * the first item from conversations.replies.
 */
export function slackThreadContextMessages(messages = [], currentTs = '', limit = 10) {
  const boundedLimit = Math.max(0, Number.parseInt(limit, 10) || 0);
  if (boundedLimit === 0) return [];

  const candidates = messages.filter(message => message?.ts !== currentTs);
  if (candidates.length <= boundedLimit) return candidates;

  const parent = candidates[0];
  if (boundedLimit === 1) return [parent];
  return [parent, ...candidates.slice(-(boundedLimit - 1))];
}

/**
 * Get user info (display name).
 */
const userCache = new Map();

export async function getUserName(userId) {
  if (userCache.has(userId)) return userCache.get(userId);

  try {
    const client = getClient();
    const res = await client.users.info({ user: userId });
    const name = res.user?.profile?.display_name
      || res.user?.profile?.real_name
      || res.user?.name
      || userId;
    userCache.set(userId, name);
    return name;
  } catch {
    return userId;
  }
}

// ── Helpers ──

function splitMessage(text, maxLen) {
  if (text.length <= maxLen) return [text];

  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    // Try to split at newline
    let splitAt = remaining.lastIndexOf('\n', maxLen);
    if (splitAt < maxLen * 0.3) splitAt = maxLen;
    chunks.push(remaining.substring(0, splitAt));
    remaining = remaining.substring(splitAt).trimStart();
  }
  return chunks;
}

function hasMarkdown(text) {
  return /```|^\s*#{1,3}\s|\*\*|__|\|.*\|.*\|/m.test(text);
}
