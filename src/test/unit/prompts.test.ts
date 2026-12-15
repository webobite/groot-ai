import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildFileQuestionPrompt, buildFixErrorsPrompt, codeFence, formatDiagnostics } from '../../lib/prompts';

test('formatDiagnostics puts errors first, then by line, and removes duplicates', () => {
  const text = formatDiagnostics([
    { line: 9, severity: 'warning', message: 'unused variable', source: 'eslint', code: 'no-unused-vars' },
    { line: 12, severity: 'error', message: "Cannot find name 'foo'.", source: 'ts', code: '2304' },
    { line: 3, severity: 'error', message: 'Missing   semicolon\n here' },
    { line: 3, severity: 'error', message: 'Missing   semicolon\n here' },
  ]);
  assert.equal(
    text,
    [
      '- Line 3 (error): Missing semicolon here',
      "- Line 12 (error, ts 2304): Cannot find name 'foo'.",
      '- Line 9 (warning, eslint no-unused-vars): unused variable',
    ].join('\n')
  );
});

test('formatDiagnostics caps the list and says how many were left out', () => {
  const items = Array.from({ length: 5 }, (_, i) => ({ line: i + 1, severity: 'error' as const, message: `e${i}` }));
  const lines = formatDiagnostics(items, 2).split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '- …and 3 more');
});

test('buildFixErrorsPrompt without diagnostics is the plain prompt', () => {
  const prompt = buildFixErrorsPrompt('x = 1', 'python', 1, []);
  assert.equal(prompt, 'Find and fix any bugs or errors in this code. Explain what was wrong.\n\n```python\nx = 1\n```');
});

test('buildFixErrorsPrompt includes diagnostics and the starting line', () => {
  const prompt = buildFixErrorsPrompt('let a: number = "s";', 'typescript', 40, [
    { line: 40, severity: 'error', message: "Type 'string' is not assignable to type 'number'." },
  ]);
  assert.match(prompt, /starts at line 40/);
  assert.match(prompt, /- Line 40 \(error\): Type 'string'/);
  assert.ok(prompt.endsWith('```typescript\nlet a: number = "s";\n```'));
});

test('buildFileQuestionPrompt keeps short files whole', () => {
  const result = buildFileQuestionPrompt(' What does this do? ', 'a.ts', 'typescript', 'const a = 1;', 1000);
  assert.equal(result.truncated, false);
  assert.equal(result.prompt, 'What does this do?\n\nFile: a.ts\n\n```typescript\nconst a = 1;\n```');
});

test('buildFileQuestionPrompt cuts long files at a line and says so', () => {
  const content = ['line1', 'line2', 'line3', 'line4'].join('\n');
  const result = buildFileQuestionPrompt('Q', 'b.py', 'python', content, 13);
  assert.equal(result.truncated, true);
  assert.match(result.prompt, /```python\nline1\nline2\n```/);
  assert.match(result.prompt, /only the first 2 lines are included/);
});

test('codeFence is longer than any backtick run in the code', () => {
  assert.equal(codeFence('plain'), '```');
  assert.equal(codeFence('has ``` inside'), '````');
  assert.equal(codeFence('has ````` inside'), '``````');
});
