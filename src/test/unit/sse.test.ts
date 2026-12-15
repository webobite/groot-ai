import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { SseParser } from '../../lib/sse';

const chunk = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`;

test('parses complete data lines', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed(chunk('Hello') + chunk(' world')), ['Hello', ' world']);
});

test('keeps a partial line until the rest arrives', () => {
  const parser = new SseParser();
  const line = chunk('split');
  assert.deepEqual(parser.feed(line.slice(0, 10)), []);
  assert.deepEqual(parser.feed(line.slice(10)), ['split']);
});

test('ignores comments, blank lines, role-only deltas and malformed JSON', () => {
  const parser = new SseParser();
  const input =
    ': keep-alive\n\n' +
    `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\n` +
    'data: {not json}\n' +
    chunk('ok');
  assert.deepEqual(parser.feed(input), ['ok']);
});

test('recognises [DONE]', () => {
  const parser = new SseParser();
  parser.feed(chunk('a') + 'data: [DONE]\n');
  assert.equal(parser.isDone, true);
});

test('flush returns a final line without a trailing newline', () => {
  const parser = new SseParser();
  const line = chunk('last').trimEnd();
  assert.deepEqual(parser.feed(line), []);
  assert.deepEqual(parser.flush(), ['last']);
});

test('handles CRLF line endings', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed(chunk('crlf').replaceAll('\n', '\r\n')), ['crlf']);
});
