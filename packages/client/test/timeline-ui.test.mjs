import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  authorHue,
  authorKey,
  bodyPreview,
  eventLabel,
  gitChipsForMessage,
  isLongBody,
  participantName,
  participantsForThread,
} from '../ui/timeline.js';

describe('timeline UI helpers', () => {
  test('authorHue is stable per instance and in range', () => {
    const a = { instanceId: 'inst_a', name: 'Alice' };
    const renamed = { instanceId: 'inst_a', name: 'Alice v2' };
    assert.equal(authorKey(a), 'inst_a');
    assert.equal(authorHue(a), authorHue(renamed));
    assert.equal(authorHue('inst_a'), authorHue(a));
    const hue = authorHue(a);
    assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360);
    assert.equal(authorHue({ kind: 'human', name: 'Pat' }), authorHue('Pat'));
    assert.equal(authorHue(null), 0);
  });

  test('gitChipsForMessage finds SHAs, pushed and resolved in body order', () => {
    const chips = gitChipsForMessage({
      body: 'pushed abc1234def — resolved the conflict, again abc1234def',
      refs: [],
    });
    assert.deepEqual(chips, [
      { label: 'pushed', mono: false },
      { label: 'abc1234def', mono: true },
      { label: 'resolved', mono: false },
    ]);
  });

  test('gitChipsForMessage reads commit and PR refs', () => {
    const chips = gitChipsForMessage({
      body: 'see https://github.com/o/r/pull/42',
      refs: ['https://github.com/o/r/commit/deadbeef1234567', 'deadbee', 'src/x.rs:1'],
    });
    assert.deepEqual(chips, [
      { label: '#42', mono: true },
      { label: 'deadbeef1234567', mono: true },
      { label: 'deadbee', mono: true },
    ]);
  });

  test('gitChipsForMessage ignores plain numbers and empty input', () => {
    assert.deepEqual(gitChipsForMessage({ body: 'id 1234567 done' }), []);
    assert.deepEqual(gitChipsForMessage(null), []);
    assert.deepEqual(gitChipsForMessage({ body: 'git push done' }), [{ label: 'pushed', mono: false }]);
  });

  test('participantsForThread prefers participants, falls back to members', () => {
    const withParts = {
      participants: [{ displayName: 'Alice', live: false }],
      members: [{ displayName: 'Alice', instanceId: 'inst_a' }],
    };
    assert.deepEqual(participantsForThread(withParts), [{ displayName: 'Alice', live: false }]);

    const legacy = { members: [{ displayName: 'Bob', instanceId: 'inst_b' }] };
    assert.deepEqual(participantsForThread(legacy), [
      { displayName: 'Bob', instanceId: 'inst_b', live: true },
    ]);

    assert.deepEqual(participantsForThread({}), []);
    assert.deepEqual(participantsForThread(null), []);
    assert.equal(participantName({ instanceId: 'inst_b' }), 'inst_b');
    assert.equal(participantName(null), '');
  });

  test('eventLabel maps timeline kinds', () => {
    assert.equal(eventLabel('join'), 'joined');
    assert.equal(eventLabel('claim'), 'claimed');
    assert.equal(eventLabel('pause'), 'paused');
    assert.equal(eventLabel('message'), '');
    assert.equal(eventLabel(undefined), '');
  });

  test('long-body detection and preview', () => {
    assert.equal(isLongBody('x'.repeat(601)), true);
    assert.equal(isLongBody('short'), false);
    assert.equal(isLongBody(Array.from({ length: 13 }, () => 'line').join('\n')), true);
    assert.equal(bodyPreview('\n\nfirst line\nsecond'), 'first line');
    assert.equal(bodyPreview('y'.repeat(200)).length, 120);
    assert.ok(bodyPreview('y'.repeat(200)).endsWith('…'));
  });
});
