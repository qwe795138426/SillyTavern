import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Measure only synthetic probes in a fresh directory. No untrusted code or real service is started.
test('Linux: same Node probe with and without mount/network namespaces', { skip: process.env.ST_RUNTIME_BWRAP !== '1' }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'permission-process-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const server = createServer(socket => socket.end());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const file = join(root, 'probe');
    writeFileSync(file, 'synthetic');
    const code = `
        const fs = require('node:fs');
        const conn = require('node:net').connect(${server.address().port}, '127.0.0.1');
        function report(network) {
            conn.destroy();
            console.log(JSON.stringify({ file: fs.existsSync(${JSON.stringify(file)}), env: !!process.env.SYNTHETIC, network }));
        }
        conn.once('connect', () => report('connected'));
        conn.once('error', error => report(error.code));
    `;
    function run(executable, args) {
        const result = spawnSync(executable, args, { cwd: root, timeout: 5000, encoding: 'utf8', env: { HOME: root, SYNTHETIC: 'yes' } });
        assert.equal(result.status, 0, result.error?.message ?? result.stderr);
        return JSON.parse(result.stdout);
    }
    const open = run(process.execPath, ['-e', code]);
    const isolated = run('/usr/bin/bwrap', ['--unshare-all', '--die-with-parent', '--clearenv', '--ro-bind', '/usr', '/usr',
        '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--chdir', '/tmp', '--', '/usr/bin/node', '-e', code]);
    t.diagnostic(JSON.stringify({ open, isolated }));
    assert.deepEqual(open, { file: true, env: true, network: 'connected' });
    assert.equal(isolated.file, false);
    assert.equal(isolated.env, false);
    assert.ok(['ENETUNREACH', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(isolated.network));
});
