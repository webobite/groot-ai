import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { ChatMessage, trimHistory } from '../../lib/history';

const sys: ChatMessage = { role: 'system', content: 'S'.repeat(40) }; // 10 tokens
const msg = (role: 'user' | 'assistant', tokens: number): ChatMessage => ({ role, content: 'x'.repeat(tokens * 4) });

test('keeps everything that fits', () => {
  const history = [sys, msg('user', 10), msg('assistant', 10), msg('user', 10)];
  assert.deepEqual(trimHistory(history, 1000), history);
});

test('drops the oldest turns first and keeps the system prompt', () => {
  const history = [sys, msg('user', 50), msg('assistant', 50), msg('user', 50), msg('assistant', 50), msg('user', 20)];
  const trimmed = trimHistory(history, 130);
  assert.equal(trimmed[0], sys);
  assert.equal(trimmed[trimmed.length - 1], history[history.length - 1]);
  assert.ok(trimmed.length < history.length);
  assert.equal(trimmed[1].role, 'user', 'window should start with a user turn');
});

test('always keeps the newest message even if it is over budget', () => {
  const history = [sys, msg('user', 500)];
  assert.deepEqual(trimHistory(history, 100), history);
});

test('works without a system prompt', () => {
  const history = [msg('user', 10), msg('assistant', 10), msg('user', 10)];
  assert.deepEqual(trimHistory(history, 25), [history[2]]);
});
