import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { isHttpUrl, isInsecureRemoteUrl } from '../../lib/url';

test('local http is fine', () => {
  assert.equal(isInsecureRemoteUrl('http://localhost:8000'), false);
  assert.equal(isInsecureRemoteUrl('http://127.0.0.1:8000'), false);
  assert.equal(isInsecureRemoteUrl('http://[::1]:8000'), false);
});

test('remote http is flagged, https is not', () => {
  assert.equal(isInsecureRemoteUrl('http://34.1.2.3'), true);
  assert.equal(isInsecureRemoteUrl('https://groot.example.com'), false);
});

test('only http and https count as server URLs', () => {
  assert.equal(isHttpUrl('https://x.example'), true);
  assert.equal(isHttpUrl('file:///etc/passwd'), false);
  assert.equal(isHttpUrl('not a url'), false);
});
