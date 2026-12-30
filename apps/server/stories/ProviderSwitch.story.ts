import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const recording = ChatFileAttachment.make({
  type: "file",
  id: ChatAttachmentId.make("voice-note-12345678-1234-1234-1234-123456789abc"),
  name: "recording.wav",
  mimeType: "audio/wav",
  sizeBytes: 1,
});

describe("Spec: Provider Switch & Context Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("hands conversation context to the new provider and back again across switches", () => {
    const t1 = Thread.ref("round-trip-switch");
    return story(
      Story.runningTurn(t1, "investigate memory leak"),
      Story.emit(Provider.assistantMessage(t1, "Found leak in cache.ts")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Codex -> Claude: old Codex thread unloads, Claude receives the Codex handoff context.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "patch cache.ts")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /Found leak in cache\.ts[\s\S]*patch cache\.ts/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Patched cache\.ts cleanly[\s\S]*verify patch/, {
        provider: codex,
        model: "gpt-5.4",
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  it.effect("[#65727] Stop settles old-provider work while a new-provider turn waits", () => {
    const thread = Thread.ref("stop-during-provider-handoff");
    return story(
      Story.runningTurn(thread, "start background work"),
      Story.emit(Provider.commandItem(thread, { id: "cmd:background", command: "vp run dev" })),
      Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),

      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),

      Story.when(
        Thread.send(thread, "continue on the new provider", { modelSelection: claudeModel }),
      ),
      Story.projection(thread, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "starting");
        assert.notEqual(runs[0]?.providerThreadId, runs.at(-1)?.providerThreadId);
      }),

      Story.succeed(Provider.interruptTurn),
      Story.projection(thread, ({ turnItems }) => {
        assert.equal(turnItems.find((item) => item.id === "cmd:background")?.status, "interrupted");
      }),

      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, /continue on the new provider/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
    );
  });

  it.effect(
    "[#65727] Stop reaches roster-only work on the previous provider after a handoff",
    () => {
      let claudeBusy = true;
      const handoff = Story.make({
        name: "stop-roster-during-handoff",
        defaultModel: claudeModel,
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: {
              sessions: {
                supportsRuntimeModeSwitchInSession: false,
                supportsMultipleProviderThreadsPerSession: false,
              },
            },
            hasPendingBackgroundWork: Effect.sync(() => claudeBusy),
          },
          codex: { driver: "codex" },
        },
      });
      const thread = Thread.ref("stop-roster-during-handoff");
      return handoff(
        Story.runningTurn(thread, "start background work"),
        Story.emit(
          Provider.backgroundTasks(thread, [{ taskId: "nested-child", kind: "subagent" }]),
        ),
        Story.when(
          Thread.queue(thread, "continue on another provider", { modelSelection: codexModel }),
        ),
        Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),
        Story.turnStarts(thread, /continue on another provider/, {
          provider: handoff.providers.codex,
        }),
        Story.when(Thread.stop(thread)),
        Story.turnInterrupts(thread, { provider: handoff.providers.codex }),
        Story.call(handoff.providers.claude.interruptTurn, {
          threadId: thread,
        }),
        Story.projection(thread, () => {
          claudeBusy = false;
        }),
        Story.succeed(handoff.providers.claude.interruptTurn),
        Story.shell(thread, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
      );
    },
  );

  it.effect(
    "[#64439] the handoff ends its sources with the model used right before the switch",
    () => {
      const t = Thread.ref("model-return-switch");
      const miniModel = { ...codexModel, model: "gpt-5.4-mini" };
      return story(
        Story.runningTurn(t, "first"),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, miniModel)),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t, /second/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, codexModel)),
        Story.when(Thread.send(t, "third")),
        Story.turnStarts(t, /third/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(Thread.send(t, "fourth")),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /fourth/, { provider: claude, model: "claude-sonnet-4-6" }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs, turnItems }) => {
          assert.deepEqual(
            runs.map((run) => run.modelSelection.model),
            ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4", "claude-sonnet-4-6"],
          );
          const handoff = turnItems.find((item) => item.type === "handoff");
          assert(handoff?.type === "handoff");
          assert.equal(handoff.fromModelSelections?.at(-1)?.model, "gpt-5.4");
        }),
      );
    },
  );

  it.effect(
    "finishes earlier queued turns on the current provider before handing context to a switched queued turn",
    () => {
      const t1 = Thread.ref("queued-before-switch");
      return story(
        Story.runningTurn(t1, "codex turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2")),
        Story.when(Thread.queue(t1, "claude turn 3", { modelSelection: claudeModel })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Turn 1 completes -> turn 2 still runs on Codex first.
        Story.emit(Provider.assistantMessage(t1, "codex answer 1")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "codex turn 2", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /codex answer 2[\s\S]*claude turn 3/, {
          provider: claude,
          model: "claude-sonnet-4-6",
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts a clean context boundary on freshContext and never leaks earlier runs to a later provider",
    () => {
      const t1 = Thread.ref("fresh-context-boundary");
      return story(
        Story.runningTurn(t1, "secret earlier turn"),
        Story.emit(Provider.assistantMessage(t1, "TOP_SECRET_EARLIER_CONTEXT")),
        Story.emit(Provider.turnCompleted(t1)),

        // Fresh context starts a clean boundary on Codex.
        Story.when(Thread.send(t1, "clean slate task", { freshContext: true })),
        Story.turnStarts(t1, "clean slate task", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /Fresh answer only[\s\S]*continue after fresh/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const handoff = p.contextHandoffs.at(-1);
          assert.isDefined(handoff);
          assert.notInclude(handoff.summaryText, "TOP_SECRET_EARLIER_CONTEXT");
          // Delivery events leave the body out; the stored record keeps it.
          assert.equal(handoff.delivery?.status, "inline");
          assert.include(handoff.summaryText, "Fresh answer only");
          assert.isNotEmpty(handoff.history?.messages ?? []);
          assert.isUndefined(handoff.bodyOmitted);
        }),
        Story.events(t1, (events) => {
          const written = events.flatMap((event) =>
            event.type === "context-handoff.updated" ? [event.payload] : [],
          );
          assert.deepEqual(
            written.map(({ delivery, history }) => [delivery?.status, history !== undefined]),
            [
              [undefined, true],
              ["pending", false],
              ["inline", false],
            ],
          );
        }),
      );
    },
  );

  it.effect(
    "applies a same-provider model change on the next turn without unloading the thread",
    () => {
      const t1 = Thread.ref("same-provider-model-change");
      const nextCodexModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      };
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.setModel(t1, nextCodexModel)),
        Story.when(Thread.send(t1, "second on mini")),
        Story.turnStarts(t1, "second on mini", { provider: codex, model: "gpt-5.4-mini" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );
});

describe("Spec: Turn Lifecycle, Runtime Requests & Provider Switch", () => {
  const story = Story.make({
    name: "turn-lifecycle",
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("routes the next turn to the new provider after provider.switch", () => {
    const t1 = Thread.ref("provider-switch");
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    return story(
      Story.runningTurn(t1, "start on codex"),
      Story.emit(Provider.assistantMessage(t1, "Codex reply")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),

      // Switch thread to Claude: old Codex thread unloads, then the next turn routes to Claude.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue on claude")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),

      // Specifically assert Claude (and NOT Codex) receives the new turn with handoff context.
      Story.turnStarts(t1, /continue on claude/, { provider: claude, model: "claude-sonnet-4-6" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from legacy ProviderSwitch & ThreadFork suites.
 */
describe("Regressions: Provider Switch & Fork Recovery", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch-fork-regressions",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect(
    "[PR #40670] preserves handoff context on the next turn when the first switched turn fails",
    () => {
      const t1 = Thread.ref("failed-first-handoff");
      return story(
        Story.runningTurn(t1, "analyze bug"),
        Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "fix xyz")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),

        // First Claude turn fails before the provider accepts the prompt.
        Story.call(claude.startTurn, { threadId: t1, text: /ROOT_CAUSE_XYZ[\s\S]*fix xyz/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["completed", "failed"]),

        // Retry on Claude still receives the Codex handoff context.
        Story.when(Thread.send(t1, "retry fix xyz")),
        Story.turnStarts(t1, /ROOT_CAUSE_XYZ[\s\S]*retry fix xyz/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[#22748] does not corrupt an active run when provider.switch is sent while a turn is running",
    () => {
      const t1 = Thread.ref("switch-while-running");
      return story(
        Story.runningTurn(t1, "still working on codex"),

        // Switching while a run is active is rejected rather than corrupting the live session.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.rejected("OrchestratorProviderSelectionBusyError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect.each(["active-writer", "connection-changed"] as const)(
    "does not recover history after %s",
    (reason) => {
      const scripted = Story.make({
        name: `no-recovery-${reason}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex", scriptOpenSession: true, scriptResumeThread: true },
        },
      });
      const thread = Thread.ref(`no-recovery-${reason}`);
      const detail = "This conversation is open in another Codex client.";
      const resumeFailure = [
        Story.call(Provider.resumeThread, {
          threadId: thread,
          nativeThreadId: `native:codex:${thread}`,
        }),
        Story.fail(Provider.resumeThread, ({ driver, providerThreadId }) =>
          reason === "connection-changed"
            ? new ProviderAdapter.ProviderAdapterConnectionMismatchError({
                driver,
                providerThreadId,
                detail,
              })
            : new ProviderAdapter.ProviderAdapterThreadInUseError({
                driver,
                providerThreadId,
                detail,
                cause: new Error("Native conversation already has a writer"),
              }),
        ),
      ];
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Establish conversation")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(thread, "Establish conversation"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.emit(Provider.streamEnded(thread)),

        Story.when(Thread.send(thread, "Continue")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.succeed(Provider.openSession),
        resumeFailure,
        ...[100, 200, 400, 800].map((ms) => [Story.advance(Duration.millis(ms)), ...resumeFailure]),

        Story.runs(thread, ["completed", "failed"]),
        Story.projection(thread, ({ contextHandoffs, providerThreads, runs, turnItems }) => {
          assert.deepEqual(
            providerThreads.map((item) => item.nativeThreadRef?.nativeId),
            [`native:codex:${thread}`],
          );
          assert.isEmpty(contextHandoffs);
          assert.isNull(runs.at(-1)?.startedAt);
          const error = turnItems.findLast((item) => item.type === "error");
          assert.equal(error?.title, "Provider turn failed to start");
          assert.equal(error?.failure?.message, detail);
        }),
      );
    },
  );

  it.effect(
    "[#65641] a grouped command runs bare and leaves history and files for the next prompt",
    () => {
      const command = Thread.ref("grouped-command-handoff");
      const path = Thread.ref("path-prompt-handoff");
      const removed = Thread.ref("removed-command-handoff");
      const withFile = Thread.ref("grouped-command-with-file");
      const steered = Thread.ref("grouped-command-with-startup-steer");
      const dropped = Thread.ref("dropped-file-before-command");
      const switched = Thread.ref("dropped-file-before-switch");
      const withCommands = Story.make({
        name: "provider-switch-grouped-commands",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "opencode", commands: ["git/hello"] },
          claude: { driver: "claudeAgent", commands: ["git/hello"], scriptEnsureThread: true },
        },
      });
      // `git/removed` is still in T3 Code's cached list, but the provider no longer has it.
      const cachedCommands = Effect.provideServiceEffect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed(
            [codexModel, claudeModel].map(({ instanceId }) => ({
              instanceId,
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
              installed: true,
              version: null,
              status: "ready" as const,
              auth: { status: "authenticated" as const },
              checkedAt: "2026-12-25T00:00:00.000Z",
              models: [],
              slashCommands: [{ name: "git/hello" }, { name: "git/removed" }],
              skills: [],
            })),
          ),
        })).pipe(Effect.provide(ProviderRegistry.layerEmpty)),
      );
      const switchToClaude = (
        thread: ThreadId,
        text: string,
        options: {
          readonly attachments?: ReadonlyArray<typeof recording>;
          readonly steer?: string;
        } = {},
      ) => [
        Story.when(Thread.switchProvider(thread, claudeModel)),
        Story.when(
          Thread.send(
            thread,
            text,
            options.attachments === undefined ? {} : { attachments: options.attachments },
          ),
        ),
        Story.call(codex.unloadThread, { threadId: thread }),
        Story.succeed(codex.unloadThread),
        Story.call(claude.ensureThread, { threadId: thread }),
        ...(options.steer === undefined ? [] : [Story.when(Thread.steer(thread, options.steer))]),
        Story.succeed(claude.ensureThread),
      ];
      const turn = (
        thread: ThreadId,
        provider: typeof codex,
        prompt: { readonly text?: string | RegExp; readonly attachments?: ReadonlyArray<string> },
      ) =>
        [
          Story.call(provider.startTurn, { threadId: thread, ...prompt }),
          Story.succeed(provider.startTurn),
          Story.emit(Provider.turnRunning(thread)),
          Story.emit(Provider.turnCompleted(thread)),
        ] as const;
      const reviewed = (thread: ThreadId) =>
        [
          Story.runningTurn(thread, "Review the release plan"),
          Story.emit(Provider.assistantMessage(thread, "Ship the cache fix first.")),
          Story.emit(Provider.turnCompleted(thread)),
        ] as const;
      const droppedRecording = (thread: ThreadId) =>
        [
          Story.when(Thread.create(thread)),
          Story.when(Thread.send(thread, "", { attachments: [recording] })),
          Story.turnStarts(thread, ""),
          Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
          Story.when(Thread.send(thread, "/git/hello WORLD")),
          ...turn(thread, codex, { text: "/git/hello WORLD", attachments: [] }),
        ] as const;
      return withCommands(
        ...reviewed(command),
        ...switchToClaude(command, "/git/hello WORLD"),
        ...turn(command, claude, { text: "/git/hello WORLD" }),
        Story.when(Thread.send(command, "What changed?")),
        ...turn(command, claude, { text: /Ship the cache fix first\.[\s\S]*What changed\?$/ }),
        Story.when(Thread.send(command, "Thanks")),
        ...turn(command, claude, { text: "Thanks" }),

        // None of these can run as a command without losing something, so each takes the history.
        ...reviewed(path),
        ...switchToClaude(path, "/etc/hosts looks wrong"),
        ...turn(path, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/etc\/hosts looks wrong$/,
        }),
        Story.when(Thread.send(path, "Thanks")),
        ...turn(path, claude, { text: "Thanks" }),
        ...reviewed(removed),
        ...switchToClaude(removed, "/git/removed WORLD"),
        ...turn(removed, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/removed WORLD$/,
        }),
        Story.when(Thread.send(removed, "Thanks")),
        ...turn(removed, claude, { text: "Thanks" }),
        ...reviewed(withFile),
        ...switchToClaude(withFile, "/git/hello WORLD", { attachments: [recording] }),
        ...turn(withFile, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/hello WORLD$/,
          attachments: ["recording.wav"],
        }),
        ...reviewed(steered),
        ...switchToClaude(steered, "/git/hello WORLD", { steer: "Also check the new files" }),
        ...turn(steered, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/hello WORLD\s+Also check the new files$/,
        }),

        ...droppedRecording(dropped),
        Story.when(Thread.send(dropped, "continue")),
        ...turn(dropped, codex, { attachments: ["recording.wav"] }),
        Story.when(Thread.send(dropped, "Thanks")),
        ...turn(dropped, codex, { text: "Thanks", attachments: [] }),

        ...droppedRecording(switched),
        ...switchToClaude(switched, "continue"),
        ...turn(switched, claude, { attachments: ["recording.wav"] }),
      ).pipe(cachedCommands);
    },
  );
});
