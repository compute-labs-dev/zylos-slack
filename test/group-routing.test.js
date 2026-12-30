import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { classifyGroupMessage, isExplicitMention } from '../src/lib/group-routing.js';

const AX = 'U06TDSQR7BJ';
const SWE = 'U0B7K6V2LTG';
const REVIEWER = 'U0B7QTWJA8L';
const FEEDBACK = 'C0B7EKUAK33';
const REVIEW_CHANNEL = 'C0B7HTYD1MK';
const threadTs = '1788534474.656419';
const reviewerConfig = {
  owner: { bound: true, user_id: AX },
  groupPolicy: 'allowlist',
  peerBotUserIds: [SWE],
  groups: { [REVIEW_CHANNEL]: { mode: 'mention', allowFrom: [AX], name: 'reviewer' } },
  message: { context_messages: 10 },
};
const sweConfig = {
  owner: { bound: false, user_id: '' },
  groupPolicy: 'allowlist',
  peerBotUserIds: [REVIEWER],
  groups: { [FEEDBACK]: { mode: 'smart', allowFrom: [], name: 'feedback' } },
  message: { context_messages: 10 },
};
const event = { channel: FEEDBACK, user: AX, ts: '1788841088.060489', thread_ts: threadTs,
  text: 'I authorize a systematic fix' };

// Exercise the production handler without starting Bolt or contacting providers.
const source = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
const start = source.indexOf('async function handleGroupMessage(');
const end = source.indexOf('// ── C4 Integration', start);
assert.ok(start >= 0 && end > start);
const handlerSource = source.slice(start, end);

function harness(config, botUserId, taskThreads = []) {
  const calls = [];
  const deliveries = [];
  const context = {
    config, classifyGroupMessage, getBotUserId: () => botUserId,
    chatHistories: new Map(), console, TASK_THREADS_DIR: '/fake/task-threads',
    isActiveTaskThread: (_dir, channel, ts) => taskThreads.includes(`${channel}|${ts}`),
    addReaction: async () => calls.push('reaction'),
    removeReaction: async () => calls.push('removeReaction'),
    trackTyping: () => calls.push('typing'),
    getUserName: async () => { calls.push('user'); return 'AX'; },
    downloadFile: async () => { calls.push('download'); return '/fake/attachment'; },
    fetchThread: async () => { calls.push('thread'); return [{ ts: threadTs, user: AX, text: 'Issue #531' }]; },
    slackThreadContextMessages: replies => replies,
    slackMessageText: message => message.text,
    logMessage: () => calls.push('log'),
    buildEndpoint: (channel, type, msg, thread) => [channel, type, msg, thread].join('|'),
    sendToAgent: (...args) => { calls.push('dispatch'); deliveries.push(args); },
  };
  return { calls, deliveries, handle: vm.runInNewContext('(' + handlerSource + ')', context) };
}

test('AX cannot bypass reviewer channel admission, even with an explicit mention', async () => {
  for (const text of [event.text, '<@' + SWE + '> please verify', '<@' + REVIEWER + '> please verify']) {
    const h = harness(reviewerConfig, REVIEWER);
    await h.handle({ ...event, text, files: [{ name: 'context.png' }] }, true);
    assert.deepEqual(h.calls, [], 'rejected channel must do no reaction, download, history or dispatch');
  }
});

test('reviewer ignores AX addressing SWE or continuing without an explicit reviewer mention', async () => {
  for (const text of ['<@' + SWE + '|SWE> please verify', event.text]) {
    const h = harness(reviewerConfig, REVIEWER);
    await h.handle({ ...event, channel: REVIEW_CHANNEL, text });
    assert.deepEqual(h.calls, []);
  }
});

test('explicit reviewer mention in its configured scope preserves addressing and thread', async () => {
  const h = harness(reviewerConfig, REVIEWER);
  const text = '<@' + REVIEWER + '|Reviewer> please review with <@' + AX + '>';
  await h.handle({ ...event, channel: REVIEW_CHANNEL, text }, true);
  assert.equal(h.deliveries.length, 1);
  assert.ok(h.deliveries[0][1].endsWith('|' + threadTs));
  assert.ok(h.deliveries[0][2].includes(text));
  assert.ok(h.deliveries[0][2].includes('Issue #531'));
  assert.equal(h.calls[0], 'reaction');
});

test('SWE accepts ordinary continuation and human mentions in its feedback thread', async () => {
  for (const text of [event.text, '<@' + AX + '> the analysis message is still wrong']) {
    const h = harness(sweConfig, SWE);
    await h.handle({ ...event, user: 'U0744HVT3JS', text });
    assert.equal(h.deliveries.length, 1);
    assert.ok(h.deliveries[0][1].endsWith('|' + threadTs));
    assert.ok(h.deliveries[0][2].includes(text));
  }
});

test('smart mode ignores messages explicitly addressed only to a peer bot', async () => {
  const h = harness({ ...sweConfig, owner: { user_id: AX } }, SWE);
  await h.handle({ ...event, text: '<@' + REVIEWER + '|Reviewer> please verify' });
  assert.deepEqual(h.calls, []);
});

test('explicitly including this bot remains admissible alongside a peer mention', async () => {
  const h = harness(sweConfig, SWE);
  await h.handle({ ...event, text: '<@' + SWE + '> coordinate with <@' + REVIEWER + '>' });
  assert.equal(h.deliveries.length, 1);
});

test('disabled groups and sender restrictions also apply to owners', async () => {
  for (const config of [
    { ...reviewerConfig, groupPolicy: 'disabled' },
    { ...reviewerConfig, groups: { [REVIEW_CHANNEL]: { mode: 'mention', allowFrom: ['UOTHER'] } } },
  ]) {
    const h = harness(config, REVIEWER);
    await h.handle({ ...event, channel: REVIEW_CHANNEL, text: '<@' + REVIEWER + '> verify' }, true);
    assert.deepEqual(h.calls, []);
  }
});

test('explicit mention matching accepts Slack piped form and rejects another identity', () => {
  assert.equal(isExplicitMention('<@' + SWE + '>', SWE), true);
  assert.equal(isExplicitMention('<@' + SWE + '|SWE agent>', SWE), true);
  assert.equal(isExplicitMention('<@' + SWE + '2>', SWE), false);
  assert.equal(isExplicitMention('<@' + REVIEWER + '>', SWE), false);
  assert.equal(isExplicitMention('SWE please verify', SWE), false);
});

const FP = 'C0AAQ7AL8SD';
const observeConfig = {
  ...sweConfig,
  groups: { [FP]: { mode: 'observe', allowFrom: [], name: 'financing-platform' } },
};
const topLevel = { channel: FP, user: AX };

test('observe mode classifies non-mentions as observe and mentions as mention', () => {
  const classify = (text, user = AX, config = observeConfig) =>
    classifyGroupMessage({ config, event: { ...topLevel, user, text }, botUserId: SWE });
  assert.equal(classify('the deploy failed on step 3'), 'observe');
  assert.equal(classify('<@' + SWE + '> why did it fail?'), 'mention');
  assert.equal(classify('<@' + REVIEWER + '> please verify'), 'ignore');
  const restricted = { ...observeConfig, groups: { [FP]: { mode: 'observe', allowFrom: ['UOTHER'] } } };
  assert.equal(classify('the deploy failed', AX, restricted), 'ignore');
  assert.equal(classify('<@' + SWE + '> why?', AX, restricted), 'ignore');
});

test('observe mode records a non-mention without waking the agent', async () => {
  const h = harness(observeConfig, SWE);
  await h.handle({ ...topLevel, ts: '1.0', text: 'the deploy failed on step 3', files: [{ name: 'log.txt' }] });
  assert.deepEqual(h.calls, ['user', 'log'], 'no reaction, download, thread read or dispatch');
  assert.equal(h.deliveries.length, 0);
});

test('observe mode records thread replies without a mention and does not dispatch them', async () => {
  const h = harness(observeConfig, SWE);
  await h.handle({ ...topLevel, ts: '2.0', thread_ts: threadTs, text: 'still broken' });
  assert.deepEqual(h.calls, ['user', 'log']);
});

test('observe mode dispatches a mention with the earlier non-mention as group context', async () => {
  const h = harness(observeConfig, SWE);
  await h.handle({ ...topLevel, ts: '1.0', text: 'the deploy failed on step 3' });
  await h.handle({ ...topLevel, ts: '2.0', text: '<@' + SWE + '> why did that fail?' }, true);
  assert.equal(h.deliveries.length, 1);
  const message = h.deliveries[0][2];
  assert.match(message, /<group-context>\nAX: the deploy failed on step 3\n<\/group-context>/);
  assert.ok(message.includes('you MUST reply'));
  assert.equal(h.calls.filter(call => call === 'reaction').length, 1);
});

test('observe mode ignores a disallowed sender entirely', async () => {
  const config = { ...observeConfig, groups: { [FP]: { mode: 'observe', allowFrom: ['UOTHER'] } } };
  const h = harness(config, SWE);
  await h.handle({ ...topLevel, ts: '1.0', text: 'context from an outsider' });
  await h.handle({ ...topLevel, ts: '2.0', text: '<@' + SWE + '> answer me' }, true);
  assert.deepEqual(h.calls, []);
  assert.equal(h.deliveries.length, 0);
});

const TASKS = 'C0BNXPB86RW';
const taskConfig = {
  ...sweConfig,
  owner: { bound: true, user_id: AX },
  groups: { [TASKS]: { mode: 'task', allowFrom: [AX], name: 'eng-ax-codex' } },
};
const registered = [`${TASKS}|${threadTs}`];

test('task mode dispatches a reply in a registered thread with its context', async () => {
  const h = harness(taskConfig, SWE, registered);
  await h.handle({ ...event, channel: TASKS, text: 'is this safe to merge?' });
  assert.equal(h.deliveries.length, 1);
  assert.match(h.deliveries[0][2], /Issue #531/);
  assert.match(h.deliveries[0][2], /active task thread this bot started/);
  assert.doesNotMatch(h.deliveries[0][2], /you MUST reply/);
  assert.ok(!h.calls.includes('reaction'));
});

test('task mode ignores top-level messages, other threads and a record of another channel', async () => {
  for (const [message, threads] of [
    [{ thread_ts: undefined }, registered],
    [{ thread_ts: '1788534999.000001' }, registered],
    [{}, [`${FEEDBACK}|${threadTs}`]],
    [{}, []],
  ]) {
    const h = harness(taskConfig, SWE, threads);
    await h.handle({ ...event, channel: TASKS, ...message });
    assert.deepEqual(h.calls, [], 'no lookup, reaction, history or dispatch, not even for the owner');
  }
});

test('task mode keeps the sender allowlist and the peer-bot rule inside a registered thread', async () => {
  for (const message of [{ user: 'UOTHER' }, { text: '<@' + REVIEWER + '> please verify' }]) {
    const h = harness(taskConfig, SWE, registered);
    await h.handle({ ...event, channel: TASKS, ...message });
    assert.deepEqual(h.calls, []);
  }
});

test('task mode dispatches an explicit mention anywhere in the channel', async () => {
  const h = harness(taskConfig, SWE);
  await h.handle({ ...event, channel: TASKS, thread_ts: undefined, text: '<@' + SWE + '> status?' }, true);
  assert.equal(h.deliveries.length, 1);
  assert.match(h.deliveries[0][2], /you MUST reply/);
});

test('a registered thread changes nothing in the other modes', () => {
  for (const [mode, expected] of [['mention', 'ignore'], ['smart', 'smart'], ['observe', 'observe']]) {
    const config = { ...taskConfig, groups: { [TASKS]: { mode, allowFrom: [AX] } } };
    assert.equal(classifyGroupMessage({
      config, event: { ...event, channel: TASKS }, botUserId: SWE, isTaskThread: () => true,
    }), expected);
  }
});
