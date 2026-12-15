import { test, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import { AbortError, HttpError, TimeoutError, requestText, streamText } from '../../lib/httpClient';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let handler: Handler = (_req, res) => res.end('ok');

const server = http.createServer((req, res) => handler(req, res));
const ready = new Promise<string>((resolve) => {
  server.listen(0, '127.0.0.1', () => {
    resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });
});
after(() => {
  server.closeAllConnections();
  server.close();
});

test('requestText returns the body and sends headers', async () => {
  const base = await ready;
  handler = (req, res) => res.end(String(req.headers.authorization));
  assert.equal(await requestText(`${base}/v1/models`, { method: 'GET', headers: { Authorization: 'Bearer k' } }), 'Bearer k');
});

test('requestText rejects with HttpError on 401', async () => {
  const base = await ready;
  handler = (_req, res) => {
    res.statusCode = 401;
    res.end('nope');
  };
  await assert.rejects(requestText(`${base}/x`, { method: 'GET' }), (err: unknown) => err instanceof HttpError && err.status === 401);
});

test('requestText times out on a stalled server', async () => {
  const base = await ready;
  handler = () => {
    /* never answer */
  };
  await assert.rejects(requestText(`${base}/x`, { method: 'GET', timeoutMs: 100 }), TimeoutError);
});

test('requestText can be aborted', async () => {
  const base = await ready;
  handler = () => {
    /* never answer */
  };
  const controller = new AbortController();
  const pending = requestText(`${base}/x`, { method: 'GET', signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, AbortError);
});

test('requestText refuses non-http URLs', async () => {
  await assert.rejects(requestText('file:///etc/passwd', { method: 'GET' }), /Unsupported URL protocol/);
});

test('streamText decodes a multi-byte character split across chunks', async () => {
  const base = await ready;
  const bytes = Buffer.from('नमस्ते 🌳', 'utf8');
  handler = (_req, res) => {
    res.write(bytes.subarray(0, 4)); // splits the first Devanagari character
    setTimeout(() => res.end(bytes.subarray(4)), 10);
  };
  let text = '';
  await streamText(`${base}/s`, { method: 'POST' }, (t) => (text += t));
  assert.equal(text, 'नमस्ते 🌳');
  assert.ok(!text.includes('�'));
});

test('streamText rejects with HttpError and the body on 400', async () => {
  const base = await ready;
  handler = (_req, res) => {
    res.statusCode = 400;
    res.end('context too long');
  };
  await assert.rejects(
    streamText(`${base}/s`, { method: 'POST' }, () => undefined),
    (err: unknown) => err instanceof HttpError && err.status === 400 && err.message.includes('context too long')
  );
});

test('streamText enforces the first-byte timeout', async () => {
  const base = await ready;
  handler = () => {
    /* never answer */
  };
  await assert.rejects(streamText(`${base}/s`, { method: 'POST', firstByteTimeoutMs: 100 }, () => undefined), TimeoutError);
});

test('streamText enforces the idle timeout once streaming', async () => {
  const base = await ready;
  handler = (_req, res) => {
    res.write('data: first\n');
    /* then go silent */
  };
  let got = '';
  await assert.rejects(
    streamText(`${base}/s`, { method: 'POST', firstByteTimeoutMs: 1000, idleTimeoutMs: 150 }, (t) => (got += t)),
    TimeoutError
  );
  assert.equal(got, 'data: first\n');
});

test('streamText can be aborted mid-stream', async () => {
  const base = await ready;
  handler = (_req, res) => {
    res.write('data: a\n');
  };
  const controller = new AbortController();
  const pending = streamText(`${base}/s`, { method: 'POST', signal: controller.signal }, () => controller.abort());
  await assert.rejects(pending, AbortError);
});
