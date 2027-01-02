import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const script = new URL('./gemini-workers.mjs', import.meta.url);
const run = (args, key) => promisify(execFile)(process.execPath, args, {
  env: { ...process.env, GEMINI_API_KEY: key },
  timeout: 10_000
});

test('importing the script does not call Gemini', async () => {
  const code = `
    globalThis.fetch = async () => { console.log('fetch called'); throw new Error('blocked'); };
    await import(${JSON.stringify(script.href)});
  `;
  const { stdout, stderr } = await run(['--input-type=module', '--eval', code], 'fake-key');
  assert.equal(stdout, '');
  assert.equal(stderr, '');
});

test('direct invocation without a key fails before any request', async () => {
  await assert.rejects(run([fileURLToPath(script)], ''), error => (
    error.code === 1 && /Set GEMINI_API_KEY/.test(error.stderr)
  ));
});

test('main makes one triage request and logs the assessment', async t => {
  const logs = t.mock.method(console, 'log', () => {});
  const { main } = await import(script);
  const requests = [];
  const client = async (url, options) => {
    requests.push(options);
    const text = JSON.stringify({ assessment: 'Two checks failed.' });
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
  };

  assert.equal(await main('fake-key', client), 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['x-goog-api-key'], 'fake-key');
  assert.match(JSON.parse(requests[0].body).contents[0].parts[0].text, /duplicate order IDs/);
  const entries = logs.mock.calls.map(call => JSON.parse(call.arguments[0]));
  assert.equal(entries.at(-1).assessment, 'Two checks failed.');
  assert.equal(entries.at(-1).requestId, entries[0].requestId);
});

test('main reports a failed request', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const { main } = await import(script);
  let calls = 0;
  const client = async () => {
    calls++;
    return new Response(null, { status: 429 });
  };

  assert.equal(await main('fake-key', client), 1);
  assert.equal(calls, 1);
  assert.match(errors.mock.calls[0].arguments[0], /triage received HTTP 429/);
});
