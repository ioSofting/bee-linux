import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process';

export interface RunResult {
    /** Exit code; null: not started (missing program), killed or timed out */
    code: number | null;
    stdout: string;
    stderr: string;
    /** Why it did not run: ENOENT, timeout ... */
    error?: string;
}

/** The same with the output as it is, bytes (the content of a file) */
export interface RawResult extends Omit<RunResult, 'stdout'> {
    stdout: Buffer;
}

export interface RunOptions {
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
    /** Written to stdin of the program, which is closed then (without it, stdin is left alone) */
    input?: string | Buffer;
}

function outcome(err: ExecFileException | null): Pick<RunResult, 'code' | 'error'> {
    if (!err) {
        return { code: 0 };
    }
    const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
    return typeof e.code === 'number' ? { code: e.code } : { code: null, error: e.killed ? 'timeout' : String(e.code ?? e.message) };
}

function feed(child: ChildProcess, input: string | Buffer | undefined): void {
    if (input !== undefined && child.stdin) {
        // a program that refuses ends without reading all of it: no error for that
        child.stdin.on('error', () => undefined);
        child.stdin.end(input);
    }
}

/**
 * Runs a program without a shell and never throws: the agent asks many small programs (systemctl, df, journalctl),
 * any of which may be missing or slow on a server.
 */
export function run(file: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
    return new Promise(resolve => {
        const child = execFile(
            file,
            args,
            {
                timeout: opts.timeout ?? 30_000,
                maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
                env: opts.env ?? { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
                encoding: 'utf8',
            },
            (err, stdout, stderr) => resolve({ ...outcome(err), stdout: stdout ?? '', stderr: stderr ?? '' }),
        );
        feed(child, opts.input);
    });
}

/** As run, with stdout as bytes */
export function runRaw(file: string, args: string[], opts: RunOptions = {}): Promise<RawResult> {
    return new Promise(resolve => {
        const child = execFile(
            file,
            args,
            {
                timeout: opts.timeout ?? 30_000,
                maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
                env: opts.env ?? { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
                encoding: 'buffer',
            },
            (err, stdout, stderr) =>
                resolve({ ...outcome(err), stdout: stdout ?? Buffer.alloc(0), stderr: stderr ? stderr.toString('utf8') : '' }),
        );
        feed(child, opts.input);
    });
}
