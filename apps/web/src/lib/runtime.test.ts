import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
// Load the runtime's module graph once at collection, outside the per-test timeout;
// each case re-evaluates it from that cache after vi.resetModules().
import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("web runtime tracing", () => {
  it("keeps user tracing without exporting to configured legacy relay collectors", async () => {
    vi.resetModules();
    vi.stubEnv("T3CODE_TELEMETRY_ENABLED", "true");
    vi.stubEnv("T3CODE_OTEL_SDK_DISABLED", "false");
    vi.stubEnv("OTEL_SDK_DISABLED", "false");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", {});
    const listUrl = "https://relay.example.test/v1/environments";
    const fetchFn = vi.fn<typeof fetch>(async (input) =>
      String(input) === listUrl
        ? Response.json({ environments: [] })
        : new Response(null, { status: 202 }),
    );
    vi.stubGlobal("fetch", fetchFn);
    const { runtime: freshRuntime } = await import("./runtime");
    const { ManagedRelay } = await import("@t3tools/client-runtime/relay");
    const { setDelegate } = await import("../observability/clientTracer");
    const userSpans: Array<string> = [];

    try {
      expect(
        await freshRuntime.runPromise(
          ManagedRelay.ManagedRelayClient.pipe(
            Effect.flatMap((client) => client.listEnvironments({ clerkToken: "test-token" })),
          ),
        ),
      ).toEqual([]);

      setDelegate(
        Tracer.make({
          span(options) {
            userSpans.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        }),
      );
      await freshRuntime.runPromise(Effect.void.pipe(Effect.withSpan("user.work")));
      expect(userSpans).toEqual(["user.work"]);
    } finally {
      setDelegate(null);
      await freshRuntime.dispose();
    }

    expect(fetchFn.mock.calls.map(([input]) => String(input))).toEqual([listUrl]);
  });
});

it("binds the personal session, relay requests and cache namespace together until reload", async () => {
  vi.resetModules();
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
  vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
  vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://official.example.test");
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  const relayUrl = "https://personal.example.test";
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        accountId: "personal",
        refreshToken: `pr_${"a".repeat(64)}`,
        fcmProjectId: null,
      }),
    )
    .mockResolvedValueOnce(Response.json({ accessToken: "personal-token" }))
    .mockResolvedValueOnce(Response.json({ environments: [] }))
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", request);
  const official = await import("../cloud/personalRelay");
  const original = await import("../cloud/publicConfig");
  await official.signInPersonalRelay(relayUrl, "personal-key");
  expect([...values.values()].join("")).not.toContain("personal-key");
  expect(original.resolveCloudPublicConfig().relayUrl).toBe("https://official.example.test");

  vi.resetModules();
  const personal = await import("../cloud/personalRelay");
  const config = await import("../cloud/publicConfig");
  expect(config.hasCloudPublicConfig()).toBe(false);
  expect(config.hasRelayConfig()).toBe(true);
  expect(personal.relayStorageKey("catalog")).not.toBe(official.relayStorageKey("catalog"));
  const { runtime } = await import("./runtime");
  const { ManagedRelay } = await import("@t3tools/client-runtime/relay");
  try {
    const clerkToken = await personal.personalRelay!.readClerkToken();
    await runtime.runPromise(
      ManagedRelay.ManagedRelayClient.pipe(
        Effect.flatMap((client) => client.listEnvironments({ clerkToken })),
      ),
    );
    await personal.signOutPersonalRelay();
    expect(config.resolveCloudPublicConfig().relayUrl).toBe(relayUrl);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      `${relayUrl}/v1/personal/login`,
      `${relayUrl}/v1/personal/refresh`,
      `${relayUrl}/v1/environments`,
      `${relayUrl}/v1/personal/logout`,
    ]);
    const init = request.mock.calls[2]?.[1];
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer personal-token");
  } finally {
    await runtime.dispose();
  }

  vi.resetModules();
  const restored = await import("../cloud/publicConfig");
  expect(restored.hasCloudPublicConfig()).toBe(true);
  expect(restored.resolveCloudPublicConfig().relayUrl).toBe("https://official.example.test");
});
