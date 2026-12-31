import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TELNYX_API_KEY = 'test-telnyx-key';

const { default: handler } = await import('../api/speak-lola.js');

const REAL_FETCH = globalThis.fetch;
const AUDIO = Buffer.from('fake-mp3-bytes');
function mp3(status = 200, body = AUDIO) {
  return { ok: status >= 200 && status < 300, status, headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'audio/mpeg' : null) }, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength), text: async () => 'err' };
}
function err(status, body) {
  return { ok: false, status, text: async () => body };
}

function makeRes() {
  const out = { code: 200, headers: {}, body: null, sent: null };
  return [{
    setHeader(k, v) { out.headers[k] = v; },
    status(c) { out.code = c; return this; },
    json(o) { out.body = o; return o; },
    send(b) { out.sent = b; return b; }
  }, out];
}
const req = (body) => ({ method: 'POST', headers: {}, body, on: () => {} });

// /api/speak-lola speaks in Lola's ONE voice — her own Telnyx voice (lib/voice-mode.js) — through
// lib/elevenlabs.js synthesize(). GET or POST both work; there is no per-request provider switch.

test('empty text -> 400', async () => {
  const [res, out] = makeRes();
  await handler(req({ text: '   ' }), res);
  assert.equal(out.code, 400);
  assert.equal(out.body.error, 'missing_text');
});

test('Telnyx speaks: audio/mpeg bytes come back, no key leak', async () => {
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).includes('api.telnyx.com/v2/text-to-speech/voices')) return { ok: true, status: 200, json: async () => ({ voices: [] }) };
    if (String(url).includes('api.telnyx.com/v2/text-to-speech/speech')) return mp3();
    throw new Error('unexpected fetch ' + url);
  };
  try {
    const [res, out] = makeRes();
    await handler(req({ text: 'Hello beautiful' }), res);
    assert.equal(out.code, 200);
    assert.equal(out.headers['Content-Type'], 'audio/mpeg');
    assert.ok(out.sent, 'audio bytes sent');
    assert.ok(seen.some(u => u.includes('text-to-speech/speech')), 'spoke through Telnyx');
    assert.ok(!JSON.stringify(out.body).includes('test-telnyx-key'), 'no key leak');
  } finally { globalThis.fetch = REAL_FETCH; }
});

test('a voice Telnyx refuses is dropped and the next real voice is tried once', async () => {
  let speech = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('text-to-speech/voices')) return { ok: true, status: 200, json: async () => ({ voices: [{ voice_id: 'Telnyx.NaturalHD.astra', language: 'en-US', gender: 'female' }] }) };
    if (u.includes('text-to-speech/speech')) { speech += 1; return speech === 1 ? err(500, 'bad voice') : mp3(); }
    throw new Error('unexpected fetch ' + u);
  };
  try {
    const [res, out] = makeRes();
    await handler(req({ text: 'Hi' }), res);
    assert.equal(out.code, 200);
    assert.equal(speech, 2, 'one retry with another voice');
  } finally { globalThis.fetch = REAL_FETCH; }
});

test('Telnyx down -> 500 with the reason and no key leak', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('text-to-speech/voices')) return { ok: true, status: 200, json: async () => ({ voices: [] }) };
    return err(500, 'boom');
  };
  try {
    const [res, out] = makeRes();
    await handler(req({ text: 'Hi' }), res);
    assert.equal(out.code, 500);
    assert.equal(out.body.ok, false);
    assert.ok(!JSON.stringify(out.body).includes('test-telnyx-key'), 'no key leak');
  } finally { globalThis.fetch = REAL_FETCH; }
});
