import { createHash } from 'node:crypto';
import { applyTextEdit, MAX_CONFIG_SIZE, type FilesRequest, type ReplyMessage, type TextEdit } from './lib/protocol.js';
import type { Log } from './config.js';
import type { FileFailure, FileStat, Root } from './root.js';

/**
 * Command files: text files that the owner of the server allows in /etc/bee-linux/files.conf, listed, read and changed
 * from the portal through the helper bee-root (as root; it checks every path again). The portal reads a file once
 * and sends back only an edit with the hash of what it read: the agent refuses it if the file has another content by
 * now. Nothing of the content goes to the log.
 */

/** What the command needs of the helper (a fake in the tests) */
export type FileAccess = Pick<Root, 'fileList' | 'fileStat' | 'fileRead' | 'fileWrite'>;

/** The answer to the portal: state and the fields of ReplyMessage */
export type FilesAnswer = { state: 'done' | 'error' } & Pick<ReplyMessage, 'message' | 'content' | 'hash' | 'mtime' | 'editable'>;

export const FILE_CHANGED = 'Die Datei hat sich auf dem Server inzwischen geändert: neu holen';
const TOO_LARGE = `Zu groß (höchstens ${MAX_CONFIG_SIZE / 1024} kB)`;
const HASH = /^[0-9a-f]{64}$/;

export function sha256(data: Buffer): string {
    return createHash('sha256').update(data).digest('hex');
}

/** An absolute path without control characters, as the helper takes it; null if not */
export function filePath(path: unknown): string | null {
    return typeof path === 'string' && path.startsWith('/') && path.length <= 4096 && !/[\x00-\x1f\x7f]/.test(path) ? path : null;
}

/** "512 Bytes", "1,2 kB" */
export function sizeText(bytes: number): string {
    return bytes < 1024 ? `${bytes} Bytes` : `${(bytes / 1024).toFixed(1).replace('.', ',')} kB`;
}

/** The text of the bytes of a file: UTF-8 without NUL, exactly (a BOM stays); null if it is no text */
export function decodeText(data: Buffer): string | null {
    if (data.includes(0)) {
        return null;
    }
    try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
        return null;
    }
}

function validEdit(edit: unknown): TextEdit | null {
    const e = edit as Partial<TextEdit> | null;
    return !!e &&
        typeof e === 'object' &&
        typeof e.base === 'string' &&
        (e.base === '' || HASH.test(e.base)) &&
        typeof e.hash === 'string' &&
        HASH.test(e.hash) &&
        Number.isInteger(e.at) &&
        Number.isInteger(e.remove) &&
        typeof e.insert === 'string'
        ? (e as TextEdit)
        : null;
}

/** An existing file as text, with the hash of its bytes */
async function readText(access: FileAccess, path: string, st: FileStat): Promise<{ text: string; hash: string } | FileFailure> {
    if (st.size > MAX_CONFIG_SIZE) {
        return { error: TOO_LARGE };
    }
    const r = await access.fileRead(path);
    if ('error' in r) {
        return r;
    }
    if (r.data.length > MAX_CONFIG_SIZE) {
        return { error: TOO_LARGE };
    }
    const text = decodeText(r.data);
    return text === null ? { error: 'nur Textdateien' } : { text, hash: sha256(r.data) };
}

const fail = (message: string): FilesAnswer => ({ state: 'error', message });

/**
 * Carries out a request of the command files
 *
 * @param by who asked, for the log
 */
export async function handleFiles(req: FilesRequest | undefined, access: FileAccess, log: Log, by = '?'): Promise<FilesAnswer> {
    switch (req?.action) {
        case 'list': {
            const r = await access.fileList();
            if ('error' in r) {
                return fail(r.error);
            }
            log.debug(`Editable files for ${by}: ${r.files.length}${r.truncated ? '+' : ''}`);
            return { state: 'done', editable: r };
        }

        case 'read': {
            const path = filePath(req.path);
            if (!path) {
                return fail('Kein gültiger absoluter Pfad');
            }
            const st = await access.fileStat(path);
            if ('error' in st) {
                return fail(st.error);
            }
            if (!st.exists) {
                return fail('Die Datei gibt es nicht');
            }
            const r = await readText(access, path, st);
            if ('error' in r) {
                return fail(r.error);
            }
            log.info(`File ${st.path} read for ${by}`);
            return { state: 'done', content: r.text, hash: r.hash, mtime: st.mtime };
        }

        case 'write': {
            const path = filePath(req.path);
            const edit = validEdit(req.edit);
            if (!path || !edit) {
                return fail('Ungültige Anfrage');
            }
            const st = await access.fileStat(path);
            if ('error' in st) {
                return fail(st.error);
            }
            // a file that is not there counts as empty, with the base ''
            let current = '';
            let base = '';
            if (st.exists) {
                const r = await readText(access, path, st);
                if ('error' in r) {
                    return fail(r.error);
                }
                current = r.text;
                base = r.hash;
            }
            if (edit.base !== base) {
                return fail(FILE_CHANGED);
            }
            let result: string;
            try {
                result = applyTextEdit(current, edit);
            } catch (e) {
                return fail(e.message);
            }
            const data = Buffer.from(result, 'utf8');
            const hash = sha256(data);
            if (hash !== edit.hash) {
                return fail('Das Ergebnis der Änderung passt nicht zu dem im Portal: neu holen');
            }
            if (data.length > MAX_CONFIG_SIZE) {
                return fail(TOO_LARGE);
            }
            if (data.includes(0)) {
                return fail('nur Textdateien');
            }
            if (st.exists && result === current) {
                return { state: 'done', hash, mtime: st.mtime, message: `${st.path} unverändert` };
            }
            const w = await access.fileWrite(path, base || 'new', data);
            if ('error' in w) {
                return fail(w.error);
            }
            log.info(`File ${w.path} ${st.exists ? 'written' : 'created'} for ${by}: ${data.length} bytes, sha256 ${hash.slice(0, 12)}`);
            return { state: 'done', hash, mtime: w.mtime, message: `${w.path} ${st.exists ? 'geschrieben' : 'angelegt'} (${sizeText(data.length)})` };
        }
    }
    return fail('Ungültige Anfrage');
}
