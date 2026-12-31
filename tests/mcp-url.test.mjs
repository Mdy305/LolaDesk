/** tests/mcp-url.test.mjs — only the operator can get the MCP connection URL. Run: node tests/mcp-url.test.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.LOLA_TOOLS_SECRET = 'test-secret-for-mcp';
const { default: handler } = await import('../api/admin/mcp-url.js');
const run = async (headers = {}, method = 'GET') => { let r = {}; await handler({ method, headers, query: {} }, { setHeader() {}, status(c) { r.code = c; return this; }, json(b) { r.body = b; return this; } }); return r; };
test('no sign-in → 401 and never a URL', async () => { const r = await run(); assert.equal(r.code, 401); assert.equal(r.body.url, undefined); });
test('wrong method → 405', async () => { assert.equal((await run({}, 'POST')).code, 405); });
