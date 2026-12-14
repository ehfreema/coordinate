import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MESSAGE_TYPES,
  addressedTo,
  isMessageType,
  isValidTo,
  normalizeTo,
} from '../dist/envelope.js';
import { parseClientFrame } from '../dist/wire.js';

describe('isMessageType', () => {
  test('accepts every documented message type', () => {
    const valid = [
      'question',
      'plan',
      'handoff',
      'claim',
      'decision',
      'feedback',
      'update',
      'blocker',
      'fyi',
      'human',
    ];
    for (const value of valid) {
      assert.equal(isMessageType(value), true, `expected ${value} to be valid`);
    }
    // The exported list must stay in lock-step with the accepted values.
    assert.deepEqual([...MESSAGE_TYPES], valid);
  });

  test('rejects invalid values', () => {
    for (const value of ['', 'unknown', 123, null, undefined, {}, [], true]) {
      assert.equal(isMessageType(value), false, `expected ${String(value)} to be invalid`);
    }
  });
});

describe('isValidTo', () => {
  test('accepts all, instance ids and role addresses', () => {
    for (const value of ['all', 'inst_abc', 'role:art', 'inst_123-xyz', 'role:a']) {
      assert.equal(isValidTo(value), true, `expected ${value} to be valid`);
    }
  });

  test('rejects empty, bare role prefix and whitespace', () => {
    for (const value of ['', 'role:', 'has space', 'a\nb', ' role:art', 'role:art ']) {
      assert.equal(isValidTo(value), false, `expected ${JSON.stringify(value)} to be invalid`);
    }
  });
});

describe('normalizeTo', () => {
  test('defaults undefined and empty to all', () => {
    assert.equal(normalizeTo(undefined), 'all');
    assert.equal(normalizeTo(''), 'all');
    assert.equal(normalizeTo(), 'all');
  });

  test('preserves non-empty addresses', () => {
    assert.equal(normalizeTo('all'), 'all');
    assert.equal(normalizeTo('inst_abc'), 'inst_abc');
    assert.equal(normalizeTo('role:art'), 'role:art');
  });
});

describe('addressedTo', () => {
  test('all matches any instance, with or without roles', () => {
    assert.equal(addressedTo('all', 'inst_a', []), true);
    assert.equal(addressedTo('all', 'inst_b', ['art']), true);
  });

  test('an exact instance id matches only that instance', () => {
    assert.equal(addressedTo('inst_a', 'inst_a', []), true);
    assert.equal(addressedTo('inst_a', 'inst_a', ['dev']), true);
    assert.equal(addressedTo('inst_a', 'inst_b', []), false);
    assert.equal(addressedTo('inst_a', 'inst_b', ['art']), false);
  });

  test('a role address matches sessions carrying that role', () => {
    assert.equal(addressedTo('role:art', 'inst_b', ['art']), true);
    assert.equal(addressedTo('role:art', 'inst_b', ['dev', 'art']), true);
    assert.equal(addressedTo('role:art', 'inst_b', ['dev']), false);
    assert.equal(addressedTo('role:art', 'inst_b', []), false);
  });

  test('unrelated addresses do not match', () => {
    assert.equal(addressedTo('inst_z', 'inst_a', ['art']), false);
    assert.equal(addressedTo('role:dev', 'inst_a', ['art']), false);
  });
});

describe('parseClientFrame', () => {
  test('parses a hello frame', () => {
    const frame = parseClientFrame(
      JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        clientVersion: '0.1.0',
        projectId: 'three-hands/dungeon-game',
        branch: 'main',
        roles: ['art'],
      }),
    );
    assert.equal(frame.type, 'hello');
    assert.equal(frame.protocolVersion, 1);
    assert.equal(frame.projectId, 'three-hands/dungeon-game');
    assert.deepEqual(frame.roles, ['art']);
  });

  test('parses rpc and ping frames', () => {
    const rpc = parseClientFrame(
      JSON.stringify({ type: 'rpc', id: 'rpc_1', method: 'post', params: { body: 'hi' } }),
    );
    assert.equal(rpc.type, 'rpc');
    assert.equal(rpc.id, 'rpc_1');
    assert.equal(rpc.method, 'post');
    assert.deepEqual(rpc.params, { body: 'hi' });

    assert.deepEqual(parseClientFrame(JSON.stringify({ type: 'ping' })), { type: 'ping' });
  });

  test('throws on malformed JSON', () => {
    assert.throws(() => parseClientFrame('not json'), SyntaxError);
    assert.throws(() => parseClientFrame('{'), SyntaxError);
    assert.throws(() => parseClientFrame(''), SyntaxError);
  });

  test('throws when type is missing or not a string', () => {
    assert.throws(() => parseClientFrame(JSON.stringify({ id: 'rpc_1' })), /invalid frame/);
    assert.throws(() => parseClientFrame(JSON.stringify({ type: 123 })), /invalid frame/);
    assert.throws(() => parseClientFrame(JSON.stringify({ type: null })), /invalid frame/);
    assert.throws(() => parseClientFrame('null'), /invalid frame/);
    assert.throws(() => parseClientFrame('"hello"'), /invalid frame/);
    assert.throws(() => parseClientFrame('[]'), /invalid frame/);
  });
});
