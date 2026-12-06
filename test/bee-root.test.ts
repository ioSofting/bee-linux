import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The file actions of the helper bee-root, run as the user of the test: a copy of the script whose settings, owner
 * and folders point into a temporary folder (each replacement is checked, so the copy never works on /etc). Only on
 * Linux: bee-root needs bash and GNU coreutils.
 */

const skip = process.platform !== 'linux' && 'bee-root needs Linux (bash, GNU coreutils)';

const sha = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

function helperIn(dir: string): string {
    let text = readFileSync(new URL('../bee-root', import.meta.url), 'utf8');
    const set = (key: string, value: string): void => {
        const re = new RegExp(`^${key}=.*$`, 'm');
        assert.match(text, re, `bee-root sets ${key}`);
        text = text.replace(re, `${key}='${value}'`);
    };
    set('CONF', join(dir, 'root.conf'));
    set('LOG_DIR', join(dir, 'log'));
    set('FILES_CONF', join(dir, 'files.conf'));
    set('FILES_BACKUP', join(dir, 'backup'));
    set('ROOT_UID', String(process.getuid!()));
    set('ROOT_GID', String(process.getgid!()));
    set('SAFE_TOP', dir);
    const file = join(dir, 'bee-root');
    writeFileSync(file, text, { mode: 0o755 });
    return file;
}

test('bee-root: files of files.conf, the deny list, atomic writes with backup and log', { skip }, () => {
    const dir = realpathSync(mkdtempSync(join(os.tmpdir(), 'bee-root-')));
    try {
        const helper = helperIn(dir);
        const run = (args: string[], input?: string | Buffer): { code: number | null; out: string; err: string } => {
            const r = spawnSync('bash', [helper, ...args], { input: Buffer.from(input ?? ''), encoding: 'buffer' });
            return { code: r.status, out: r.stdout.toString('utf8'), err: r.stderr.toString('utf8') };
        };
        const refused = (args: string[], code: string, input?: string | Buffer): void => {
            const r = run(args, input);
            assert.equal(r.code, 2, `${args.join(' ')}: ${r.out}${r.err}`);
            assert.match(r.err, new RegExp(`^bee-root: ${code}: `), args.join(' '));
        };
        const etc = join(dir, 'etc');
        const conf = join(dir, 'files.conf');
        mkdirSync(join(etc, 'sub'), { recursive: true });
        mkdirSync(join(etc, 'open'));
        chmodSync(join(etc, 'open'), 0o777);
        mkdirSync(join(dir, 'outside'));
        writeFileSync(join(etc, 'app.conf'), 'a=1\n', { mode: 0o640 });
        writeFileSync(join(etc, 'sub', 'deep.conf'), 'deep\n');
        writeFileSync(join(etc, 'bin.dat'), Buffer.from([0x61, 0, 0x62]));
        writeFileSync(join(etc, 'big.conf'), 'x'.repeat(524289));
        writeFileSync(join(etc, 'open', 'x.conf'), 'x\n');
        writeFileSync(join(dir, 'outside', 'secret.txt'), 'secret\n');
        writeFileSync(join(dir, 'single.conf'), 'single\n');
        symlinkSync('app.conf', join(etc, 'ok-link'));
        symlinkSync('../outside/secret.txt', join(etc, 'out-link'));
        symlinkSync('/etc/shadow', join(etc, 'shadow-link'));

        // off: no file, only comments, or a file others may change
        assert.match(run(['can']).out, /^files=0$/m);
        refused(['file-list'], 'off');
        writeFileSync(conf, '# nothing\n\n', { mode: 0o644 });
        assert.match(run(['can']).out, /^files=0$/m);
        writeFileSync(conf, `# allowed\n\n  ${etc}  \n${join(dir, 'single.conf')}\nrelative/path\n${etc}/\n`);
        chmodSync(conf, 0o664);
        assert.match(run(['can']).out, /^files=0$/m);
        chmodSync(conf, 0o644);
        const can = run(['can']).out;
        assert.match(can, /^files=1$/m);
        assert.match(can, /^apt=[01]$/m, 'the other abilities stay');

        // list: the paths, then regular files, shallow first; no links, nothing from a folder others may write
        const list = run(['file-list']);
        assert.equal(list.code, 0, list.err);
        const lines = list.out.trim().split('\n');
        assert.deepEqual(
            lines.filter(l => l.startsWith('root\t')),
            [`root\t${etc}`, `root\t${join(dir, 'single.conf')}`],
        );
        const files = lines.filter(l => l.startsWith('file\t')).map(l => l.split('\t'));
        const listed = files.map(f => f[1]);
        assert.deepEqual([...listed].sort(), [join(dir, 'single.conf'), join(etc, 'app.conf'), join(etc, 'big.conf'), join(etc, 'bin.dat'), join(etc, 'sub', 'deep.conf')].sort());
        assert.ok(listed.indexOf(join(etc, 'app.conf')) < listed.indexOf(join(etc, 'sub', 'deep.conf')), 'shallow first');
        const app = files.find(f => f[1] === join(etc, 'app.conf'))!;
        assert.equal(app[2], '4');
        assert.equal(Number(app[3]), Math.floor(statSync(join(etc, 'app.conf')).mtimeMs / 1000));
        assert.ok(!lines.includes('truncated'));

        // read
        assert.deepEqual(run(['file-read', join(etc, 'app.conf')]), { code: 0, out: 'a=1\n', err: '' });
        assert.equal(run(['file-read', join(etc, 'ok-link')]).out, 'a=1\n', 'a link to an allowed file');
        assert.equal(run(['file-read', join(dir, 'single.conf')]).out, 'single\n');
        refused(['file-read', join(etc, 'out-link')], 'not-allowed');
        refused(['file-read', `${etc}/../outside/secret.txt`], 'not-allowed');
        refused(['file-read', join(dir, 'outside', 'secret.txt')], 'not-allowed');
        refused(['file-read', join(etc, 'shadow-link')], 'denied');
        refused(['file-read', join(etc, 'bin.dat')], 'binary');
        refused(['file-read', join(etc, 'big.conf')], 'too-large');
        refused(['file-read', 'etc/app.conf'], 'bad-path');
        refused(['file-read', `${etc}/a\nb`], 'bad-path');
        refused(['file-read', join(etc, 'open', 'x.conf')], 'unsafe');
        refused(['file-read', join(etc, 'sub')], 'not-regular');
        refused(['file-read', join(etc, 'nope.conf')], 'missing');
        assert.equal(run(['file-read']).code, 2);
        assert.equal(run(['file-read', join(etc, 'app.conf'), 'more']).code, 2);

        // stat
        const st = run(['file-stat', join(etc, 'app.conf')]);
        assert.match(st.out, new RegExp(`^file\\t${join(etc, 'app.conf')}\\t4\\t\\d+\\n$`));
        assert.equal(run(['file-stat', join(etc, 'new.conf')]).out, `new\t${join(etc, 'new.conf')}\n`);
        refused(['file-stat', join(etc, 'nodir', 'x.conf')], 'missing');
        refused(['file-stat', join(dir, 'other.conf')], 'not-allowed');

        // write: only on the content it was based on
        refused(['file-write', join(etc, 'app.conf'), sha('other')], 'changed', 'a=2\n');
        assert.equal(readFileSync(join(etc, 'app.conf'), 'utf8'), 'a=1\n');
        assert.equal(run(['file-write', join(etc, 'app.conf'), 'xyz'], 'a=2\n').code, 2);
        refused(['file-write', join(etc, 'app.conf'), sha('a=1\n')], 'binary', Buffer.from([0x61, 0, 0x0a]));
        refused(['file-write', join(etc, 'app.conf'), sha('a=1\n')], 'too-large', 'x'.repeat(524289));
        const w = run(['file-write', join(etc, 'app.conf'), sha('a=1\n')], 'a=2\n');
        assert.equal(w.code, 0, w.err);
        assert.match(w.out, new RegExp(`^file\\t${join(etc, 'app.conf')}\\t4\\t\\d+\\n$`));
        assert.equal(readFileSync(join(etc, 'app.conf'), 'utf8'), 'a=2\n');
        assert.equal(statSync(join(etc, 'app.conf')).mode & 0o777, 0o640, 'the mode stays');
        const backups = join(dir, 'backup', etc, 'app.conf');
        assert.deepEqual(readdirSync(backups).map(f => readFileSync(join(backups, f), 'utf8')), ['a=1\n']);
        assert.equal(statSync(join(dir, 'backup')).mode & 0o777, 0o700);
        const log = readFileSync(join(dir, 'log', 'files.log'), 'utf8');
        assert.match(log, new RegExp(`^\\S+Z\\t${join(etc, 'app.conf')}\\t4\\t${sha('a=2\n')}\\t${sha('a=1\n')}\\n$`));
        assert.ok(!log.includes('a=2'), 'never the content');

        // through a link: the target is written, the link stays
        assert.equal(run(['file-write', join(etc, 'ok-link'), sha('a=2\n')], 'a=3\n').code, 0);
        assert.equal(readFileSync(join(etc, 'app.conf'), 'utf8'), 'a=3\n');
        assert.ok(lstatSync(join(etc, 'ok-link')).isSymbolicLink());

        // a new file only in an allowed folder, and only if it is still new
        assert.equal(run(['file-write', join(etc, 'sub', 'new.conf'), 'new'], 'n\n').code, 0);
        assert.equal(readFileSync(join(etc, 'sub', 'new.conf'), 'utf8'), 'n\n');
        assert.equal(statSync(join(etc, 'sub', 'new.conf')).mode & 0o777, 0o644);
        refused(['file-write', join(etc, 'sub', 'new.conf'), 'new'], 'changed', 'm\n');
        refused(['file-write', join(etc, 'gone.conf'), sha('x')], 'changed', 'x\n');
        refused(['file-write', join(dir, 'other.conf'), 'new'], 'not-allowed', 'x\n');
        refused(['file-write', join(etc, 'open', 'y.conf'), 'new'], 'unsafe', 'x\n');
        assert.deepEqual(readdirSync(etc).filter(f => f.startsWith('.bee-root.')), [], 'no temporary file left');

        // the last 10 copies per file
        let content = 'a=3\n';
        for (let i = 4; i < 16; i++) {
            const next = `a=${i}\n`;
            assert.equal(run(['file-write', join(etc, 'app.conf'), sha(content)], next).code, 0);
            content = next;
        }
        assert.equal(readdirSync(backups).length, 10);
        assert.ok(readdirSync(backups).every(f => readFileSync(join(backups, f), 'utf8') !== 'a=1\n'), 'the oldest went');

        // never, whatever files.conf says
        writeFileSync(conf, '/\n');
        for (const path of [
            '/etc/shadow',
            '/etc/gshadow-',
            '/etc/sudoers',
            '/etc/sudoers.d/admins',
            '/etc/ssh/ssh_host_ed25519_key',
            '/etc/ssl/private/server.key',
            '/etc/bee-linux/root.conf',
            '/var/lib/bee-linux/device.json',
            '/opt/bee-linux/bee-root',
            '/var/backups/bee-linux/files/etc/hosts',
            '/proc/self/environ',
            '/etc/../etc/shadow',
        ]) {
            refused(['file-read', path], 'denied');
            refused(['file-write', path, 'new'], 'denied', 'x\n');
        }
        assert.equal(run(['file-read', join(etc, 'app.conf')]).out, content, 'all of / allowed, the rest of the checks stay');
        if (process.getuid!() !== 0 && existsSync('/etc/hostname')) {
            refused(['file-read', '/etc/hostname'], 'unsafe');
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
