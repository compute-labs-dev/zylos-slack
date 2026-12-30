import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseArgs, sendTaskMessage } from '../scripts/codex-monitor-send.js';
import { initClient } from '../src/lib/client.js';
import { isActiveTaskThread } from '../src/lib/task-thread-store.js';

test('bot sender accepts a configured root task message', () => {
  assert.deepEqual(
    parseArgs(['--channel', 'C0BNXPB86RW', '--task', 'AX-143', '--ttl-days', '7']),
    { channel: 'C0BNXPB86RW', task: 'AX-143', 'ttl-days': '7', ttlMs: 604800000 },
  );
});

test('bot sender validates channel, thread, task, and TTL', () => {
  assert.throws(() => parseArgs(['--channel', '../bad', '--task', 'AX-143']), /channel/);
  assert.throws(() => parseArgs(['--channel', 'C0BNXPB86RW']), /task/);
  assert.throws(() => parseArgs([
    '--channel', 'C0BNXPB86RW', '--task', 'AX-143', '--thread-ts', '../../bad',
  ]), /thread-ts/);
  assert.throws(() => parseArgs([
    '--channel', 'C0BNXPB86RW', '--task', 'AX-143', '--ttl-days', '91',
  ]), /at most 90/);
  assert.throws(() => parseArgs([
    '--channel', 'C0BNXPB86RW', '--task', 'bad\nlabel',
  ]), /printable/);
  assert.throws(() => parseArgs([
    '--channel', 'C0BNXPB86RW', '--task', 'AX-143',
    '--thread-ts', '1786645179.152059', '--ttl-days', '7',
  ]), /new task root/);
});

test('a long message whose second part fails still registers its thread', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-send-'));
  let posts = 0;
  initClient('xoxb-test-not-a-token').chat.postMessage = async () => {
    posts += 1;
    if (posts > 1) throw new Error('timeout');
    return { ok: true, ts: '1786645179.152059' };
  };
  try {
    await assert.rejects(
      sendTaskMessage({ channel: 'C0BNXPB86RW', task: 'AX-143' }, 'x'.repeat(4000), { directory }),
      /first part was posted, then: timeout.*--thread-ts 1786645179\.152059/,
    );
    assert.equal(isActiveTaskThread(directory, 'C0BNXPB86RW', '1786645179.152059'), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
