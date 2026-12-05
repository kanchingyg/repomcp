import { spawn } from "node:child_process";

export type RunResult = {
  command: string[];
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
};

export type RunOptions = {
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
};

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 64 * 1024;

/** Run an argv without a shell, with a timeout and capped output. Never rejects. */
export function runCommand(argv: string[], opts: RunOptions): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise((resolvePromise) => {
    const result: RunResult = {
      command: argv,
      cwd: opts.cwd,
      exitCode: null,
      signal: null,
      timedOut: false,
      truncated: false,
      stdout: "",
      stderr: "",
    };
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: opts.cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CI: "1", FORCE_COLOR: "0" },
      });
    } catch (e) {
      result.stderr = String(e);
      resolvePromise(result);
      return;
    }
    const append = (key: "stdout" | "stderr") => (chunk: Buffer) => {
      if (result[key].length >= maxBytes) {
        result.truncated = true;
        return;
      }
      result[key] += chunk.toString("utf8");
      if (result[key].length > maxBytes) {
        result[key] = result[key].slice(0, maxBytes);
        result.truncated = true;
      }
    };
    child.stdout?.on("data", append("stdout"));
    child.stderr?.on("data", append("stderr"));
    const timer = setTimeout(() => {
      result.timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      result.stderr += `${result.stderr ? "\n" : ""}${String(e)}`;
      resolvePromise(result);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      result.exitCode = code;
      result.signal = signal;
      resolvePromise(result);
    });
  });
}
