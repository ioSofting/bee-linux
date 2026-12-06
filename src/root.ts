import { spawn } from 'node:child_process';
import { MAX_CONFIG_SIZE, type DockerContainer, type EditableFile, type EditableFiles, type Pm2Process } from './lib/protocol.js';
import { run, runRaw, type RawResult } from './run.js';

/**
 * What needs root goes through the helper bee-root (install.sh puts it to /opt/bee-linux, owned by root) with
 * `sudo -n`: the sudoers rule allows the user of bee-linux this one program, and the helper allows only fixed
 * actions with checked arguments (packages by name), what /etc/bee-linux/root.conf switches on. So apt-get itself
 * is not open to the user (with its options -o it could run anything as root), and Docker is asked without giving
 * the user the group docker (that would be root as well).
 */

export interface RootAbilities {
    /** apt-get update and upgrade of named packages */
    apt: boolean;
    /** systemctl reboot */
    reboot: boolean;
    /** the processes of pm2 of BEE_PM2_USER */
    pm2: boolean;
    /** the containers of Docker */
    docker: boolean;
    /** reading for the AI access: logs of Docker and pm2, nginx -t, certbot certificates */
    logs: boolean;
    /** update of bee-linux itself from npm (self-update) */
    update: boolean;
    /** restart a failed unit, or clear its failed state */
    services: boolean;
    /** list, read and write the text files that /etc/bee-linux/files.conf allows */
    files: boolean;
}

const NONE: RootAbilities = { apt: false, reboot: false, pm2: false, docker: false, logs: false, update: false, services: false, files: false };

/** A package name as Debian allows it; nothing that could be taken for an option */
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9]+)?$/;

export function parseAbilities(text: string): RootAbilities {
    const on = (key: string): boolean => new RegExp(`^${key}=1$`, 'm').test(text);
    return {
        apt: on('apt'),
        reboot: on('reboot'),
        pm2: on('pm2'),
        docker: on('docker'),
        logs: on('logs'),
        update: on('update'),
        services: on('services'),
        files: on('files'),
    };
}

/** A file of the helper (file-stat, file-write): canonical path, size, mtime (ms); exists false: it may be created */
export interface FileStat extends EditableFile {
    exists: boolean;
}

/** Why the helper did not do it, as the portal shows it */
export interface FileFailure {
    error: string;
}

/** Lines of file-list: "root\tpath", "file\tpath\tsize\tmtime (s)", "truncated"; the files sorted by path */
export function parseFileList(text: string): EditableFiles {
    const roots: string[] = [];
    const files: EditableFile[] = [];
    let truncated = false;
    for (const line of text.split('\n')) {
        const [kind, path, size, mtime] = line.split('\t');
        if (kind === 'root' && path?.startsWith('/')) {
            roots.push(path);
        } else if (kind === 'file' && path?.startsWith('/') && /^\d+$/.test(size ?? '') && /^\d+$/.test(mtime ?? '')) {
            files.push({ path, size: Number(size), mtime: Number(mtime) * 1000 });
        } else if (kind === 'truncated') {
            truncated = true;
        }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { roots, files, ...(truncated ? { truncated } : {}) };
}

/** The line of file-stat and file-write: "file\tpath\tsize\tmtime (s)", or "new\tpath"; null: something else */
export function parseFileStat(text: string): FileStat | null {
    const [kind, path, size, mtime] = text.trim().split('\t');
    if (!path?.startsWith('/')) {
        return null;
    }
    if (kind === 'new') {
        return { path, exists: false, size: 0, mtime: 0 };
    }
    return kind === 'file' && /^\d+$/.test(size ?? '') && /^\d+$/.test(mtime ?? '')
        ? { path, exists: true, size: Number(size), mtime: Number(mtime) * 1000 }
        : null;
}

/** The refusals of the file actions of the helper ("bee-root: CODE: text") */
const FILE_REFUSALS: Record<string, string> = {
    off: 'Dateien bearbeiten ist auf dem Server nicht freigegeben (/etc/bee-linux/files.conf)',
    'bad-path': 'Kein gültiger absoluter Pfad',
    denied: 'Diese Datei lässt sich aus dem Portal nie bearbeiten',
    'not-allowed': 'Nicht freigegeben: der Besitzer des Servers erlaubt nur die Dateien und Ordner in /etc/bee-linux/files.conf',
    unsafe: 'Ein Ordner auf dem Weg gehört nicht root oder andere dürfen darin schreiben: dort bearbeitet bee-linux nichts',
    missing: 'Die Datei oder ihr Ordner fehlt',
    'not-regular': 'Keine normale Datei',
    'too-large': `Zu groß (höchstens ${MAX_CONFIG_SIZE / 1024} kB)`,
    binary: 'nur Textdateien',
    changed: 'Die Datei hat sich auf dem Server inzwischen geändert: neu holen',
};

/** The text of a failed file action for the portal */
export function fileError(r: Pick<RawResult, 'code' | 'stderr' | 'error'>): string {
    const code = /^bee-root: ([a-z-]+): /m.exec(r.stderr)?.[1];
    return (code && FILE_REFUSALS[code]) || (r.stderr || r.error || `Ende mit ${r.code}`).trim().slice(-300);
}

/** Lines "name\timage\tstate\tstatus" of `docker ps -a --format` */
export function parseDocker(text: string): DockerContainer[] {
    const list: DockerContainer[] = [];
    for (const line of text.split('\n')) {
        const [name, image, state, status = ''] = line.split('\t');
        if (!name || !image || !state) {
            continue;
        }
        const health = /\((healthy|unhealthy)\)/.exec(status)?.[1] ?? (/\(health: starting\)/.test(status) ? 'starting' : undefined);
        const exit = /^Exited \((\d+)\)/.exec(status);
        list.push({
            name,
            image,
            state,
            ...(health ? { health } : {}),
            ...(exit ? { exitCode: Number(exit[1]) } : {}),
        });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
}

/** Lines "name\tstatus\trestarts" the helper makes of `pm2 jlist` (nothing else of it: jlist has the environment) */
export function parsePm2(text: string): Pm2Process[] {
    const list: Pm2Process[] = [];
    for (const line of text.split('\n')) {
        const [name, status, restarts] = line.split('\t');
        if (name && status) {
            list.push({ name, status, restarts: Number(restarts) || 0 });
        }
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
}

export class Root {
    constructor(private readonly helper: string) {}

    private call(args: string[], timeout = 60_000): ReturnType<typeof run> {
        return run('sudo', ['-n', this.helper, ...args], { timeout });
    }

    /** A reading action of the helper for a tool of the AI (docker-logs, pm2-logs, nginx-test, certbot) */
    read(args: string[]): ReturnType<typeof run> {
        return run('sudo', ['-n', this.helper, ...args], { timeout: 90_000, maxBuffer: 32 * 1024 * 1024 });
    }

    async abilities(): Promise<RootAbilities> {
        const r = await this.call(['can'], 15_000);
        return r.code === 0 ? parseAbilities(r.stdout) : NONE;
    }

    /** Loads the lists of packages again; the error text if it failed */
    async aptUpdate(): Promise<string | null> {
        const r = await this.call(['apt-update'], 15 * 60_000);
        return r.code === 0 ? null : (r.stderr || r.stdout || r.error || `Ende mit ${r.code}`).trim().slice(-500);
    }

    /** null: no pm2 or not allowed */
    async pm2(): Promise<Pm2Process[] | null> {
        const r = await this.call(['pm2'], 30_000);
        return r.code === 0 ? parsePm2(r.stdout) : null;
    }

    /** null: no Docker or not allowed */
    async docker(): Promise<DockerContainer[] | null> {
        const r = await this.call(['docker'], 30_000);
        return r.code === 0 ? parseDocker(r.stdout) : null;
    }

    /**
     * Upgrades the packages, with the output of apt-get as it comes. Resolves with the exit code (null: not started).
     *
     * @param packages names, checked before (PACKAGE_NAME); the helper checks them again
     * @param onOutput the output, piece by piece
     */
    aptUpgrade(packages: string[], onOutput: (text: string) => void): Promise<number | null> {
        return new Promise(resolve => {
            const child = spawn('sudo', ['-n', this.helper, 'apt-upgrade', ...packages], {
                stdio: ['ignore', 'pipe', 'pipe'],
                env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
            });
            child.stdout.on('data', (b: Buffer) => onOutput(b.toString('utf8')));
            child.stderr.on('data', (b: Buffer) => onOutput(b.toString('utf8')));
            child.on('error', err => {
                onOutput(`${err.message}\n`);
                resolve(null);
            });
            child.on('close', code => resolve(code));
        });
    }

    /**
     * Downloads the newest bee-linux and starts install.sh in a unit of its own, which restarts this agent shortly
     * after. The version that is being installed, or the error.
     */
    async selfUpdate(): Promise<{ version: string } | { error: string }> {
        const r = await this.call(['self-update'], 5 * 60_000);
        const version = r.stdout.trim().split('\n').pop() ?? '';
        return r.code === 0 && /^\d+\.\d+\.\d+/.test(version)
            ? { version }
            : { error: (r.stderr || r.stdout || r.error || `Ende mit ${r.code}`).trim().slice(-500) };
    }

    /**
     * Restarts a failed unit, or clears its failed state (the helper refuses one that is not failed)
     *
     * @returns the output, and whether it worked
     */
    async unit(action: 'restart' | 'reset-failed', name: string): Promise<{ ok: boolean; text: string }> {
        const r = await this.call(['unit', action, name], 200_000);
        return { ok: r.code === 0, text: (r.stdout + r.stderr || r.error || `Ende mit ${r.code}`).trim().slice(-4000) };
    }

    private file(args: string[], input?: Buffer): Promise<RawResult> {
        return runRaw('sudo', ['-n', this.helper, ...args], { timeout: 90_000, ...(input ? { input } : {}) });
    }

    /** The paths of files.conf and the files in them */
    async fileList(): Promise<EditableFiles | FileFailure> {
        const r = await this.file(['file-list']);
        return r.code === 0 ? parseFileList(r.stdout.toString('utf8')) : { error: fileError(r) };
    }

    /** An allowed file, or (exists false) one that may be created there */
    async fileStat(path: string): Promise<FileStat | FileFailure> {
        const r = await this.file(['file-stat', path]);
        if (r.code !== 0) {
            return { error: fileError(r) };
        }
        return parseFileStat(r.stdout.toString('utf8')) ?? { error: 'Unerwartete Antwort von bee-root' };
    }

    /** The content of an allowed text file, as bytes */
    async fileRead(path: string): Promise<{ data: Buffer } | FileFailure> {
        const r = await this.file(['file-read', path]);
        return r.code === 0 ? { data: r.stdout } : { error: fileError(r) };
    }

    /**
     * Replaces an allowed file (atomic, owner and mode kept, a copy of the old content kept by the helper)
     *
     * @param base sha256 of the content it replaces, or "new"
     * @returns the file as it is now
     */
    async fileWrite(path: string, base: string, data: Buffer): Promise<FileStat | FileFailure> {
        const r = await this.file(['file-write', path, base], data);
        if (r.code !== 0) {
            return { error: fileError(r) };
        }
        const st = parseFileStat(r.stdout.toString('utf8'));
        return st?.exists ? st : { error: 'Unerwartete Antwort von bee-root' };
    }

    /** Restarts the server; the agent gets SIGTERM from systemd shortly after */
    async reboot(): Promise<string | null> {
        const r = await this.call(['reboot'], 30_000);
        return r.code === 0 ? null : (r.stderr || r.error || `Ende mit ${r.code}`).trim().slice(-300);
    }
}
