import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ProxySessionStore,
  generateProxyPassword,
  isValidProxySessionId,
  safeEqual,
} from '../services/proxySessionStore.ts';

const ID = 'sess_abcdefghijklmnop';

test('sessionId validation', () => {
  assert.ok(isValidProxySessionId('abcdefghijklmnop'));
  assert.ok(isValidProxySessionId('A-b_' + 'x'.repeat(60)));
  assert.ok(!isValidProxySessionId('short'));
  assert.ok(!isValidProxySessionId('x'.repeat(65)));
  assert.ok(!isValidProxySessionId('has space in it!!'));
  assert.ok(!isValidProxySessionId(123));
});

test('password is 32-byte hex; safeEqual', () => {
  const p = generateProxyPassword();
  assert.match(p, /^[0-9a-f]{64}$/);
  assert.ok(safeEqual(p, p));
  assert.ok(!safeEqual(p, p + 'x'));
});

test('create / get / validate / expire', () => {
  const store = new ProxySessionStore();
  const now = 1_000_000;
  const s = store.createSession({ sessionId: ID, password: 'pw', durationMinutes: 5, now });
  assert.equal(s.expiresAt, now + 5 * 60_000);
  assert.equal(store.getSession(ID, now + 1)?.sessionId, ID);
  assert.ok(store.validateCredentials(ID, 'pw', now + 1));
  assert.equal(store.validateCredentials(ID, 'wrong', now + 1), undefined);
  assert.equal(store.validateCredentials('nope_nope_nope_nope', 'pw', now + 1), undefined);
  // expired
  assert.equal(store.getSession(ID, now + 5 * 60_000), undefined);
  assert.equal(store.validateCredentials(ID, 'pw', now + 5 * 60_000), undefined);
  assert.throws(() => store.createSession({ sessionId: ID, password: 'x', durationMinutes: 1, now: now + 1 }));
});

test('extend, revive from snapshot, purge emits remove', () => {
  const store = new ProxySessionStore();
  const removed: string[] = [];
  store.onRemove((id, reason) => removed.push(`${id}:${reason}`));
  const now = Date.now();
  const s = store.createSession({ sessionId: ID, password: 'pw', durationMinutes: 1, now });
  const e = store.extendSession(ID, 2, undefined, now);
  assert.equal(e.expiresAt, now + 3 * 60_000);
  assert.equal(e.renewedCount, 1);
  assert.equal(e.durationMinutes, 2);

  // reaped while settling → revived from snapshot, extended from now
  store.deleteSession(ID);
  const later = now + 10 * 60_000;
  const r = store.extendSession(ID, 1, s, later);
  assert.equal(r.expiresAt, later + 60_000);

  assert.deepEqual(store.purgeExpired(later + 60_001), [ID]);
  assert.deepEqual(removed, [`${ID}:disconnected`, `${ID}:expired`]);
  assert.throws(() => store.extendSession(ID, 1));
});

test('reserve/release', () => {
  const store = new ProxySessionStore();
  assert.ok(store.reserve(ID));
  assert.ok(!store.reserve(ID));
  store.release(ID);
  store.createSession({ sessionId: ID, password: 'pw', durationMinutes: 1 });
  assert.ok(!store.reserve(ID)); // active session
});
