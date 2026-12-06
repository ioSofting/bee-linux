import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Agent } from '../src/agent.js';
import { loadConfig, type Log } from '../src/config.js';
import { decodeText, FILE_CHANGED, filePath, handleFiles, sizeText } from '../src/files.js';
import { fileError, parseFileList, parseFileStat, type FileFailure, type FileStat, type Root, type RootAbilities } from '../src/root.js';
import type { EditableFiles, JobMessage, ReplyMessage, TextEdit } from '../src/lib/protocol.js';
import { run, runRaw } from '../src/run.js';

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** The edit the portal sends: replace `remove` characters at `at` of `before` with `insert` */
function edit(before: string | null, at: number, remove: number, insert: string): TextEdit {
    const after = (before ?? '').slice(0, at) + insert + (before ?? '').slice(at + remove);
    return { base: before === null ? '' : sha(Buffer.from(before, 'utf8')), at, remove, insert, hash: sha(Buffer.from(after, 'utf8')) };
}

/** The helper, in memory: files below /etc, a write takes a moment */
class FakeRoot {
    files = new Map<string, { data: Buffer; mtime: number }>();
    writes: { path: string; base: string; data: string }[] = [];
    allowed = true;

    async abilities(): Promise<RootAbilities> {
        return { apt: false, reboot: false, pm2: false, docker: false, logs: false, update: false, services: false, files: this.allowed };
    }

    async fileList(): Promise<EditableFiles | FileFailure> {
        return { roots: ['/etc'], files: [...this.files].map(([path, f]) => ({ path, size: f.data.length, mtime: f.mtime })) };
    }

    async fileStat(path: string): Promise<FileStat | FileFailure> {
        if (!path.startsWith('/etc/')) {
            return { error: fileError({ code: 2, stderr: `bee-root: not-allowed: ${path} is not in files.conf\n` }) };
        }
        const f = this.files.get(path);
        return f ? { path, exists: true, size: f.data.length, mtime: f.mtime } : { path, exists: false, size: 0, mtime: 0 };
    }

    async fileRead(path: string): Promise<{ data: Buffer } | FileFailure> {
        const f = this.files.get(path);
        return f ? { data: f.data } : { error: 'missing' };
    }

    async fileWrite(path: string, base: string, data: Buffer): Promise<FileStat | FileFailure> {
        await new Promise(r => setTimeout(r, 20));
        this.writes.push({ path, base, data: data.toString('utf8') });
        const mtime = (this.files.get(path)?.mtime ?? 1_700_000_000_000) + 1000;
        this.files.set(path, { data, mtime });
        return { path, exists: true, size: data.length, mtime };
    }
}

function quietLog(lines: string[] = []): Log {
    return { debug: m => lines.push(m), info: m => lines.push(m), warn: m => lines.push(m), error: m => lines.push(m) };
}

test('files: the lines of the helper', () => {
    assert.deepEqual(parseFileList('root\t/etc/nginx\nroot\t/etc/hosts\nfile\t/etc/nginx/nginx.conf\t1500\t1700000000\nfile\t/etc/hosts\t200\t1700000001\nfile\tbad\t1\t1\ntruncated\n'), {
        roots: ['/etc/nginx', '/etc/hosts'],
        files: [
            { path: '/etc/hosts', size: 200, mtime: 1_700_000_001_000 },
            { path: '/etc/nginx/nginx.conf', size: 1500, mtime: 1_700_000_000_000 },
        ],
        truncated: true,
    });
    assert.deepEqual(parseFileList(''), { roots: [], files: [] });
    assert.deepEqual(parseFileStat('file\t/etc/hosts\t200\t1700000001\n'), { path: '/etc/hosts', exists: true, size: 200, mtime: 1_700_000_001_000 });
    assert.deepEqual(parseFileStat('new\t/etc/nginx/x.conf\n'), { path: '/etc/nginx/x.conf', exists: false, size: 0, mtime: 0 });
    assert.equal(parseFileStat('something'), null);
    assert.equal(fileError({ code: 2, stderr: 'bee-root: changed: /etc/hosts has another content by now\n' }), FILE_CHANGED);
    assert.equal(fileError({ code: 2, stderr: 'bee-root: binary: no text file\n' }), 'nur Textdateien');
    assert.match(fileError({ code: 2, stderr: 'bee-root: too-large: more than 524288 bytes\n' }), /höchstens 512 kB/);
    assert.equal(fileError({ code: 1, stderr: 'sudo: a password is required\n' }), 'sudo: a password is required');
    assert.equal(fileError({ code: null, stderr: '', error: 'timeout' }), 'timeout');
    assert.equal(filePath('/etc/hosts'), '/etc/hosts');
    assert.equal(filePath('etc/hosts'), null);
    assert.equal(filePath('/etc/a\nb'), null);
    assert.equal(filePath(7), null);
    assert.equal(sizeText(512), '512 Bytes');
    assert.equal(sizeText(1229), '1,2 kB');
    assert.equal(decodeText(Buffer.from([0x61, 0x00])), null);
    assert.equal(decodeText(Buffer.from([0xc3, 0x28])), null, 'invalid UTF-8');
    assert.equal(decodeText(Buffer.from('﻿a=1\n', 'utf8')), '﻿a=1\n', 'a BOM stays, so the hash fits the bytes');
});

test('files: stdin for the helper, bytes back', async () => {
    const data = Buffer.from('ä=1\n﻿', 'utf8');
    const echo = await runRaw(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: data });
    assert.equal(echo.code, 0);
    assert.ok(echo.stdout.equals(data));
    // a refusal ends without reading: no error for the agent
    const refused = await runRaw(process.execPath, ['-e', 'process.stderr.write("bee-root: denied: x\\n"); process.exit(2)'], { input: Buffer.alloc(2 * 1024 * 1024) });
    assert.equal(refused.code, 2);
    assert.equal(fileError(refused), 'Diese Datei lässt sich aus dem Portal nie bearbeiten');
    assert.equal((await run(process.execPath, ['-e', 'process.stdout.write("ok")'])).stdout, 'ok', 'run without input as before');
});

test('files: read, and a write only on the content the portal read', async () => {
    const root = new FakeRoot();
    const lines: string[] = [];
    const log = quietLog(lines);
    const hosts = '127.0.0.1 localhost\n# Grüße 🐝\n';
    root.files.set('/etc/hosts', { data: Buffer.from(hosts, 'utf8'), mtime: 1_700_000_000_000 });
    root.files.set('/etc/bin', { data: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00]), mtime: 1 });
    root.files.set('/etc/big', { data: Buffer.alloc(600 * 1024, 0x61), mtime: 1 });

    assert.deepEqual(await handleFiles({ action: 'list' }, root, log), { state: 'done', editable: await root.fileList() as EditableFiles });
    assert.deepEqual(await handleFiles({ action: 'read', path: '/etc/hosts' }, root, log, 'anna'), {
        state: 'done',
        content: hosts,
        hash: sha(Buffer.from(hosts, 'utf8')),
        mtime: 1_700_000_000_000,
    });
    assert.deepEqual(await handleFiles({ action: 'read', path: '/etc/bin' }, root, log), { state: 'error', message: 'nur Textdateien' });
    assert.match((await handleFiles({ action: 'read', path: '/etc/big' }, root, log)).message!, /Zu groß/);
    assert.match((await handleFiles({ action: 'read', path: '/etc/none' }, root, log)).message!, /gibt es nicht/);
    assert.match((await handleFiles({ action: 'read', path: 'hosts' }, root, log)).message!, /absolute/);
    assert.match((await handleFiles({ action: 'read', path: '/root/x' }, root, log)).message!, /files\.conf/);
    assert.deepEqual(await handleFiles({ action: 'delete' } as never, root, log), { state: 'error', message: 'Ungültige Anfrage' });
    assert.deepEqual(await handleFiles(undefined, root, log), { state: 'error', message: 'Ungültige Anfrage' });

    // an edit after the emoji: positions count UTF-16 code units, as in the browser
    const at = hosts.indexOf('🐝') + 2;
    const ok = await handleFiles({ action: 'write', path: '/etc/hosts', edit: edit(hosts, at, 0, '!') }, root, log, 'anna');
    const after = `${hosts.slice(0, at)}!${hosts.slice(at)}`;
    assert.deepEqual(ok, { state: 'done', hash: sha(Buffer.from(after, 'utf8')), mtime: 1_700_000_001_000, message: `/etc/hosts geschrieben (${Buffer.byteLength(after)} Bytes)` });
    assert.deepEqual(root.writes, [{ path: '/etc/hosts', base: sha(Buffer.from(hosts, 'utf8')), data: after }]);

    // based on what was there before: refused, nothing written
    assert.deepEqual(await handleFiles({ action: 'write', path: '/etc/hosts', edit: edit(hosts, 0, 0, '#') }, root, log), { state: 'error', message: FILE_CHANGED });
    // the result is not what the portal has
    assert.match((await handleFiles({ action: 'write', path: '/etc/hosts', edit: { ...edit(after, 0, 0, '#'), hash: sha('other') } }, root, log)).message!, /neu holen/);
    // beyond the end
    assert.deepEqual(await handleFiles({ action: 'write', path: '/etc/hosts', edit: edit(after, after.length, 5, '') }, root, log), {
        state: 'error',
        message: 'Die Änderung passt nicht zum Inhalt',
    });
    assert.deepEqual(await handleFiles({ action: 'write', path: '/etc/hosts', edit: { ...edit(after, 0, 0, '\0'), base: sha(Buffer.from(after)) } }, root, log), {
        state: 'error',
        message: 'nur Textdateien',
    });
    assert.match((await handleFiles({ action: 'write', path: '/etc/hosts', edit: edit(after, 0, 0, 'x'.repeat(600 * 1024)) }, root, log)).message!, /Zu groß/);
    assert.deepEqual(await handleFiles({ action: 'write', path: '/etc/hosts' }, root, log), { state: 'error', message: 'Ungültige Anfrage' });
    assert.deepEqual(await handleFiles({ action: 'write', path: '/etc/hosts', edit: { ...edit(after, 0, 0, 'x'), at: 0.5 } }, root, log), {
        state: 'error',
        message: 'Ungültige Anfrage',
    });
    assert.equal(root.writes.length, 1);

    // nothing changed: nothing written
    const same = await handleFiles({ action: 'write', path: '/etc/hosts', edit: edit(after, 3, 0, '') }, root, log);
    assert.deepEqual(same, { state: 'done', hash: sha(Buffer.from(after)), mtime: 1_700_000_001_000, message: '/etc/hosts unverändert' });
    assert.equal(root.writes.length, 1);

    // a new file: base '', the helper gets "new"
    const conf = 'server {\n' + '    listen 80;\n'.repeat(80) + '}\n';
    const created = await handleFiles({ action: 'write', path: '/etc/nginx.conf', edit: edit(null, 0, 0, conf) }, root, log);
    assert.equal(created.state, 'done');
    assert.equal(created.message, '/etc/nginx.conf angelegt (1,2 kB)');
    assert.equal(root.writes[1].base, 'new');
    // a file that is gone meanwhile
    assert.deepEqual(await handleFiles({ action: 'write', path: '/etc/gone', edit: edit('x', 0, 0, 'y') }, root, log), { state: 'error', message: FILE_CHANGED });

    assert.ok(lines.some(l => l === 'File /etc/hosts read for anna'));
    assert.ok(lines.some(l => /^File \/etc\/hosts written for anna: \d+ bytes, sha256 [0-9a-f]{12}$/.test(l)));
    assert.ok(!lines.some(l => l.includes('localhost') || l.includes('listen')), 'never the content in the log');
});

test('files: jobs of the portal, answered with their ref; writes one after the other', async () => {
    const root = new FakeRoot();
    root.files.set('/etc/hosts', { data: Buffer.from('a\n'), mtime: 1_700_000_000_000 });
    const agent = new Agent(loadConfig({}), quietLog(), root as unknown as Root);
    const replies: ReplyMessage[] = [];
    const inner = agent as unknown as { transport: unknown; onJob(job: JobMessage): Promise<void> };
    inner.transport = {
        publish: async (topic: string, msg: ReplyMessage): Promise<boolean> => {
            assert.equal(topic, 'reply');
            replies.push(msg);
            return true;
        },
    };
    const job = (ref: string, files: JobMessage['files']): JobMessage => ({ v: 1, ts: Date.now(), cmd: 'files', ref, by: 'anna', files });

    await inner.onJob(job('r1', { action: 'list' }));
    assert.equal(replies[0].ref, 'r1');
    assert.equal(replies[0].state, 'done');
    assert.deepEqual(replies[0].editable, { roots: ['/etc'], files: [{ path: '/etc/hosts', size: 2, mtime: 1_700_000_000_000 }] });

    await inner.onJob(job('r2', { action: 'read', path: '/etc/hosts' }));
    assert.deepEqual(
        { ref: replies[1].ref, state: replies[1].state, content: replies[1].content, hash: replies[1].hash, mtime: replies[1].mtime },
        { ref: 'r2', state: 'done', content: 'a\n', hash: sha('a\n'), mtime: 1_700_000_000_000 },
    );
    assert.equal(replies[1].message, undefined);

    // two edits on the same content at once: the second one finds the file changed
    await Promise.all([
        inner.onJob(job('w1', { action: 'write', path: '/etc/hosts', edit: edit('a\n', 0, 1, 'b') })),
        inner.onJob(job('w2', { action: 'write', path: '/etc/hosts', edit: edit('a\n', 0, 1, 'c') })),
    ]);
    const w1 = replies.find(r => r.ref === 'w1')!;
    const w2 = replies.find(r => r.ref === 'w2')!;
    assert.deepEqual([w1.state, w1.hash, w1.mtime, w1.message], ['done', sha('b\n'), 1_700_000_001_000, '/etc/hosts geschrieben (2 Bytes)']);
    assert.deepEqual([w2.state, w2.message], ['error', FILE_CHANGED]);
    assert.equal(root.files.get('/etc/hosts')!.data.toString(), 'b\n');

    // switched off by the owner
    root.allowed = false;
    await inner.onJob(job('r3', { action: 'list' }));
    assert.equal(replies.at(-1)!.state, 'error');
    assert.match(replies.at(-1)!.message!, /files\.conf/);
});
