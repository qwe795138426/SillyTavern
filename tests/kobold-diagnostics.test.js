import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import express from 'express';
import { once } from 'node:events';
import { recentRequests, requestDiagnostics } from '../src/request-diagnostics.js';

const upstream = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({ default: upstream }));
jest.unstable_mockModule('../src/additional-headers.js', () => ({ getOverrideHeaders: () => ({}), setAdditionalHeaders() {}, setAdditionalHeadersByType() {} }));
const { router } = await import('../src/endpoints/backends/kobold.js');
const user = { profile: { handle: 'synthetic' }, directories: { root: 'synthetic' } };
let server;

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = user; next(); });
    app.use(requestDiagnostics);
    app.use('/api/backends/kobold', router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
});

afterAll(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
});

test.each([[429, 429], [401, 400], [524, 400]])('Kobold non-streaming upstream %i keeps trusted diagnostics and a single dispatch', async (status, expected) => {
    const message = '<b>private</b> HTTP 429';
    upstream.mockClear().mockResolvedValueOnce(new Response(JSON.stringify({ detail: { msg: message } }), { status }));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/backends/kobold/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_server: 'http://synthetic.invalid', prompt: 'synthetic' }),
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(expected);
    expect(response.headers.get('X-ST-Generation-Result')).toBe(status >= 500 ? 'unknown' : null);
    expect(await response.json()).toEqual({ error: { message } });
    const row = recentRequests(user)[0];
    expect(row).toMatchObject({
        kind: 'generation', id: response.headers.get('X-ST-Request-Id'), code: expected,
        steps: [{ stage: 'upstream', code: status, elapsed: expect.any(Number) }],
    });
    expect(JSON.stringify(row)).not.toMatch(/private|synthetic/);
});
