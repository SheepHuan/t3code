// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import -- a locked-down child process is the isolation boundary.
import type {
  PreviewAutomationResizeInput,
  PreviewAutomationColorScheme,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import { runnerSource } from "./scriptRunnerWorker.ts";
import * as NodeSea from "node:sea";
import * as HostProcess from "@t3tools/shared/HostProcess";

/** The script-side API; every call is an async hop back to the tab that owns the page. */
export interface ScriptPageHost {
  readonly goto: (url: string, options?: ScriptGotoOptions) => Promise<unknown>;
  readonly snapshot: (options?: ScriptSnapshotOptions) => Promise<unknown>;
  readonly click: (target: ScriptTarget, options?: ScriptClickOptions) => Promise<unknown>;
  readonly hover: (target: ScriptTarget, options?: ScriptClickOptions) => Promise<unknown>;
  readonly resize: (input: PreviewAutomationResizeInput) => Promise<unknown>;
  readonly setAppearance: (colorScheme: PreviewAutomationColorScheme) => Promise<unknown>;
  readonly url: () => Promise<string>;
  readonly fill: (
    target: ScriptTarget,
    text: string,
    options?: ScriptClickOptions,
  ) => Promise<unknown>;
  readonly press: (key: string, modifiers?: ReadonlyArray<string>) => Promise<unknown>;
  readonly select: (
    target: ScriptTarget,
    values: ReadonlyArray<string>,
    options?: ScriptClickOptions,
  ) => Promise<unknown>;
  readonly scroll: (options: ScriptScrollOptions) => Promise<unknown>;
  readonly waitFor: (options: ScriptWaitForOptions) => Promise<unknown>;
  readonly eval: (expression: string) => Promise<unknown>;
  readonly handoff: (reason: string, kind?: string) => Promise<unknown>;
}

export interface ScriptGotoOptions {
  readonly readiness?: "load" | "domContentLoaded" | "none" | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScriptSnapshotOptions {
  readonly scope?: "viewport" | "full" | "subtree" | undefined;
  readonly rootLocator?: string | undefined;
  readonly interactiveOnly?: boolean | undefined;
  readonly diff?: boolean | undefined;
  readonly includeVisibleText?: boolean | undefined;
}

export interface ScriptTarget {
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
}

export interface ScriptClickOptions {
  readonly button?: "left" | "right" | "middle" | undefined;
  readonly clickCount?: number | undefined;
  readonly clear?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScriptScrollOptions {
  readonly deltaX?: number | undefined;
  readonly deltaY?: number | undefined;
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
}

export interface ScriptWaitForOptions {
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
  readonly text?: string | undefined;
  readonly urlIncludes?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScriptRunResult {
  readonly value: unknown;
  readonly logs: ReadonlyArray<string>;
}

export interface RunScriptInput {
  readonly script: string;
  readonly host: ScriptPageHost;
  readonly timeoutMs?: number | undefined;
  /** Fires on tab takeover or close; the script process is killed at once and nothing more is dispatched. */
  readonly signal?: AbortSignal | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const SCRIPT_TIMEOUT_MAX_MS = 120_000;
const MAX_RESULT_BYTES = 32 * 1024;
const MAX_LOG_LINES = 100;

export class PreviewAutomationTimeoutError extends Schema.TaggedError<
  PreviewAutomationTimeoutError,
  { readonly brand: unique symbol }
>()("PreviewAutomationTimeoutError", {
  timeoutMs: Schema.Int,
  awaiting: Schema.optional(Schema.String),
}) {
  override get message(): string {
    return `The preview script did not finish within ${this.timeoutMs}ms${this.awaiting ? " while awaiting " + this.awaiting : " and was stopped"}.`;
  }
}

export class PreviewScriptAbortedError extends Schema.TaggedError<
  PreviewScriptAbortedError,
  { readonly brand: unique symbol }
>()("PreviewScriptAbortedError", { cause: Schema.optional(Schema.Defect()) }) {
  override get message(): string {
    return "The preview script stopped because browser control changed.";
  }
}

export class PreviewScriptExecutionError extends Schema.TaggedError<
  PreviewScriptExecutionError,
  { readonly brand: unique symbol }
>()("PreviewScriptExecutionError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const encodedSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");

/** Deterministically trims logs first, then the value, to the result budget. */
const boundResult = (value: unknown, logs: ReadonlyArray<string>): ScriptRunResult => {
  const note = `Result exceeded ${MAX_RESULT_BYTES} bytes; output was truncated.`;
  const kept = logs.slice(-MAX_LOG_LINES).map((line) => line.slice(0, 4_000));
  if (encodedSize({ value, logs: kept }) <= MAX_RESULT_BYTES) return { value, logs: kept };
  while (kept.length > 0) {
    kept.shift();
    if (encodedSize({ value, logs: kept }) <= MAX_RESULT_BYTES) return { value, logs: kept };
  }
  const text = JSON.stringify(value) ?? "null";
  let low = 0;
  let high = text.length;
  const fits = (length: number) =>
    encodedSize({
      value: { truncated: true, note, preview: text.slice(0, length) },
      logs: [note],
    }) <= MAX_RESULT_BYTES;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return {
    value: { truncated: true, note, preview: text.slice(0, low) },
    logs: [note],
  };
};

const hostMethods: ReadonlySet<string> = new Set([
  "hover",
  "resize",
  "setAppearance",
  "url",
  "goto",
  "snapshot",
  "click",
  "fill",
  "press",
  "select",
  "scroll",
  "waitFor",
  "eval",
  "handoff",
]);

const isHostMethod = (value: unknown): value is keyof ScriptPageHost =>
  typeof value === "string" && hostMethods.has(value);

interface WritablePipe {
  write(chunk: string): unknown;
}

const writeLine = (sink: WritablePipe | null, message: unknown): void => {
  if (sink === null) return;
  try {
    sink.write(`${JSON.stringify(message)}\n`);
  } catch {
    // The pipe closed; the exit/timeout path settles the run.
  }
};

const WARM_WORKER_IDLE_MS = 5 * 60_000;

interface WarmWorker {
  readonly child: NodeChildProcess.ChildProcess;
  readonly idleTimer: ReturnType<typeof setTimeout>;
  alive: boolean;
}

const spawnScriptWorker = (): NodeChildProcess.ChildProcess => {
  const isSea = NodeSea.isSea();
  const child = NodeChildProcess.spawn(
    process.execPath,
    isSea
      ? ["__preview-script-runner"]
      : ["--permission", "--disallow-code-generation-from-strings", "-e", runnerSource],
    {
      env: isSea
        ? { NODE_OPTIONS: "--permission --disallow-code-generation-from-strings" }
        : {
            ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
            ...(HostProcess.Platform.defaultValue() === "win32" &&
            process.env.SystemRoot !== undefined
              ? { SystemRoot: process.env.SystemRoot }
              : {}),
          },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  // EPIPE is expected when the child is killed between a reply write and the pipe close.
  child.stdin?.on("error", () => {});
  child.stderr?.resume();
  return child;
};

let warmWorker: WarmWorker | null = null;
let exitHookRegistered = false;

const killQuietly = (child: NodeChildProcess.ChildProcess) => {
  try {
    child.stdin?.destroy();
  } catch {
    // Already closed.
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
};

/** Disposes the idle pre-warmed sandbox worker if one is waiting. */
const disposeWarmWorkerPool = (): void => {
  const entry = warmWorker;
  warmWorker = null;
  if (!entry) return;
  clearTimeout(entry.idleTimer);
  entry.alive = false;
  killQuietly(entry.child);
};

const replenishWarmWorker = (): void => {
  if (warmWorker !== null || process.env.T3_DISABLE_WARM_SCRIPT_WORKER === "1") return;
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", disposeWarmWorkerPool);
  }
  const child = spawnScriptWorker();
  // Unref the idle worker and its pipes so an unused standby never keeps the server or tests alive.
  child.unref();
  (child.stdin as { unref?: () => void } | null)?.unref?.();
  (child.stdout as { unref?: () => void } | null)?.unref?.();
  (child.stderr as { unref?: () => void } | null)?.unref?.();
  const entry: WarmWorker = {
    child,
    alive: true,
    idleTimer: setTimeout(() => {
      if (warmWorker === entry) disposeWarmWorkerPool();
    }, WARM_WORKER_IDLE_MS),
  };
  entry.idleTimer.unref();
  const invalidate = () => {
    entry.alive = false;
    clearTimeout(entry.idleTimer);
    if (warmWorker === entry) warmWorker = null;
  };
  child.once("exit", invalidate);
  child.once("error", invalidate);
  warmWorker = entry;
};

const acquireScriptWorker = (): NodeChildProcess.ChildProcess => {
  const entry = warmWorker;
  warmWorker = null;
  if (entry && entry.alive && entry.child.exitCode === null && !entry.child.killed) {
    clearTimeout(entry.idleTimer);
    entry.child.ref();
    (entry.child.stdin as { ref?: () => void } | null)?.ref?.();
    (entry.child.stdout as { ref?: () => void } | null)?.ref?.();
    (entry.child.stderr as { ref?: () => void } | null)?.ref?.();
    // Pre-warm the next single-use sandbox in the background without delaying the active script.
    queueMicrotask(replenishWarmWorker);
    return entry.child;
  }
  if (entry) {
    clearTimeout(entry.idleTimer);
    killQuietly(entry.child);
  }
  queueMicrotask(replenishWarmWorker);
  return spawnScriptWorker();
};

const describeCall = (method: keyof ScriptPageHost, first: unknown) => {
  const target =
    typeof first === "object" && first !== null ? (first as Record<string, unknown>) : {};
  const locator = target.locator ?? target.selector ?? first;
  // Never echo script source, form values, URLs, or arbitrary selector text.
  const summary = ["hover", "click", "fill", "select", "waitFor"].includes(method)
    ? typeof locator === "string" &&
      /^(?:aria-ref=[a-z0-9]+|[#.][\w-]{1,48})$/i.test(locator) &&
      locator.length <= 64
      ? JSON.stringify(locator)
      : target.x !== undefined
        ? "coordinates"
        : "target"
    : typeof first === "string"
      ? first.length + " chars"
      : "";
  return "page." + method + "(" + summary + ")";
};

export const runScript = (input: RunScriptInput): Promise<ScriptRunResult> => {
  const timeoutMs = Math.min(
    SCRIPT_TIMEOUT_MAX_MS,
    Math.max(1, input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  return new Promise<ScriptRunResult>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new PreviewScriptAbortedError());
      return;
    }
    const child = acquireScriptWorker();
    let settled = false;
    const pending = new Map<number, string>();
    const timer = setTimeout(() => {
      const awaiting = pending.values().next().value;
      fail(new PreviewAutomationTimeoutError({ timeoutMs, ...(awaiting ? { awaiting } : {}) }));
    }, timeoutMs);
    const onAbort = () => fail(new PreviewScriptAbortedError());
    const cleanup = () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      killQuietly(child);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (result: ScriptRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    writeLine(child.stdin, { type: "start", script: input.script });

    const handleMessage = (raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return;
      const event = raw as {
        readonly type?: unknown;
        readonly id?: unknown;
        readonly method?: unknown;
        readonly args?: unknown;
        readonly value?: unknown;
        readonly logs?: unknown;
        readonly message?: unknown;
        readonly ok?: unknown;
        readonly error?: unknown;
      };
      if (event.type === "call") {
        if (!isHostMethod(event.method)) {
          writeLine(child.stdin, {
            type: "reply",
            id: event.id,
            ok: false,
            error: "Unknown page method.",
          });
          return;
        }
        const method = input.host[event.method] as (
          ...args: ReadonlyArray<unknown>
        ) => Promise<unknown>;
        const args = Array.isArray(event.args) ? event.args : [];
        const id = event.id;
        if (typeof id !== "number") return;
        pending.set(id, "step #" + id + " " + describeCall(event.method, args[0]));
        const reply = (message: unknown) => {
          pending.delete(id);
          // A reply can arrive after an abort killed the child; dropping it is correct.
          if (settled) return;
          try {
            writeLine(child.stdin, message);
          } catch {
            // The child is gone; the run has already settled.
          }
        };
        Promise.resolve()
          .then(() => method(...args))
          .then(
            (value) => reply({ type: "reply", id: event.id, ok: true, value }),
            (cause: unknown) =>
              reply({
                type: "reply",
                id: event.id,
                ok: false,
                error: cause instanceof Error ? cause.message : String(cause),
              }),
          );
        return;
      }
      if (event.type === "done") {
        const logs = Array.isArray(event.logs)
          ? event.logs.filter((line): line is string => typeof line === "string")
          : [];
        succeed(boundResult(event.value ?? null, logs));
        return;
      }
      if (event.type === "error") {
        fail(
          new PreviewScriptExecutionError({
            message:
              typeof event.message === "string" ? event.message.slice(0, 4_000) : "Script failed.",
          }),
        );
      }
    };

    let pendingOutput = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      pendingOutput += chunk;
      let newline = pendingOutput.indexOf("\n");
      while (newline !== -1) {
        const line = pendingOutput.slice(0, newline);
        pendingOutput = pendingOutput.slice(newline + 1);
        if (line.length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = undefined;
          }
          // After an abort or timeout the child is being killed; dispatch nothing more.
          if (!settled && parsed !== undefined) handleMessage(parsed);
        }
        newline = pendingOutput.indexOf("\n");
      }
    });
    child.on("error", (cause) =>
      fail(new PreviewScriptExecutionError({ message: cause.message, cause })),
    );
    child.on("close", (code, signal) => {
      // A settled child is one we killed ourselves.
      if (!settled) {
        fail(
          new PreviewScriptExecutionError({
            message: `The preview script process stopped unexpectedly (exit ${code ?? signal ?? "unknown"}).`,
          }),
        );
      }
    });
  });
};
