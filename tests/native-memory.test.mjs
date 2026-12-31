/** tests/native-memory.test.mjs — Telnyx native memory is always scoped to caller AND salon line. Run: node tests/native-memory.test.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { nativeMemory } = await import('../api/lib/native-memory.js');

test('query filters on the caller AND this salon line, newest first, capped', () => {
  const q = nativeMemory('+13055550001', '+13057034132').conversation_query;
  assert.match(q, /telnyx_end_user_target=eq\.\+13055550001/);
  assert.match(q, /telnyx_agent_target=eq\.\+13057034132/);
  assert.match(q, /limit=5&order=last_message_at\.desc/);
  assert.match(nativeMemory('+13055550001', '+13057034132', { limit: 99 }).conversation_query, /limit=10/);
});
test('anything that is not a clean number gets no memory — never a loose or injectable query', () => {
  assert.equal(nativeMemory('', '+13057034132'), null);
  assert.equal(nativeMemory('+13055550001', ''), null);
  assert.equal(nativeMemory('+1305555&limit=1000', '+13057034132'), null);
  assert.equal(nativeMemory('anonymous', '+13057034132'), null);
});
test('can be switched off with TELNYX_NATIVE_MEMORY=0', () => {
  process.env.TELNYX_NATIVE_MEMORY = '0';
  assert.equal(nativeMemory('+13055550001', '+13057034132'), null);
  delete process.env.TELNYX_NATIVE_MEMORY;
});
