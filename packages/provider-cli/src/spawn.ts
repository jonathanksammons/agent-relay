import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";

/**
 * Minimal child-process abstraction so adapters can be tested deterministically
 * with a fake spawner (spec §8/§9 — "testable with fixtures and mocked processes").
 */
export interface ChildLike {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable | null;
  on(event: "close", cb: (code: number | null) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  kill(signal?: NodeJS.Signals): void;
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type SpawnFn = (command: string, args: string[], opts: SpawnOptions) => ChildLike;

/** Default spawner. Uses a shell on Windows so `.cmd` shims resolve. */
export const defaultSpawn: SpawnFn = (command, args, opts) => {
  const isWin = process.platform === "win32";
  return nodeSpawn(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    shell: isWin,
    windowsHide: true,
  }) as unknown as ChildLike;
};

/**
 * A scripted fake child process for tests: emits the given stdout/stderr chunks,
 * then closes with `exitCode`. Honors kill().
 */
export function makeFakeChild(script: {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number | null;
  error?: Error;
  delayMs?: number;
}): ChildLike {
  const emitter = new EventEmitter();
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const stdin = new Writable({ write(_c, _e, cb) { cb(); } });
  let killed = false;

  const run = () => {
    if (killed) return;
    if (script.error) {
      emitter.emit("error", script.error);
      return;
    }
    for (const c of script.stdout ?? []) stdout.push(c);
    for (const c of script.stderr ?? []) stderr.push(c);
    stdout.push(null);
    stderr.push(null);
    emitter.emit("close", script.exitCode ?? 0);
  };

  setTimeout(run, script.delayMs ?? 0);

  return {
    stdout,
    stderr,
    stdin,
    on(event: string, cb: (arg: never) => void) {
      emitter.on(event, cb as (arg: unknown) => void);
    },
    kill() {
      killed = true;
      emitter.emit("close", null);
    },
  };
}
