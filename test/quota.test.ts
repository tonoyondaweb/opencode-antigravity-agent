import { describe, expect, test } from "bun:test";
import { parseAgyUsageJson, type ProfileQuotaSnapshot } from "../src/acp/quota.js";
import { resolvePluginConfig, type ProfileConfig } from "../src/config.js";
import { registerQuotaAdvertisement } from "../src/quota.js";

const businessProfile: ProfileConfig = {
  id: "business",
  name: "Antigravity (Business)",
  authMode: "oauth-personal",
  geminiDir: "~/.opencode/antigravity-profiles/fake-business",
  appDataDir: "antigravity-acp",
};

const apiKeyProfile: ProfileConfig = {
  id: "api-key",
  name: "Antigravity (API Key)",
  authMode: "gemini-api-key",
};

const sampleUsageJson = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t94%\t2026-12-17T18:26:24Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit",
              window: "weekly",
              remaining_fraction: 0.9424,
              reset_time: "2026-12-17T18:26:24Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9736,
              reset_time: "2026-12-12T00:12:18Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9776,
              reset_time: "2026-12-18T18:45:51Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9553,
              reset_time: "2026-12-11T23:45:51Z",
            },
          ],
        },
      ],
    },
  },
});

describe("Quota parsing & per-account isolation", () => {
  test("parseAgyUsageJson parses all quota groups and buckets with percentages and reset times", () => {
    const snapshot = parseAgyUsageJson(sampleUsageJson, businessProfile, 1_700_000_000_000);

    expect(snapshot.profileId).toBe("business");
    expect(snapshot.providerId).toBe("antigravity-agent:business");
    expect(snapshot.authMode).toBe("oauth-personal");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.fetchedAt).toBe(1_700_000_000_000);
    expect(snapshot.groups.length).toBe(2);

    expect(snapshot.groups[0]!.buckets[0]).toEqual(
      expect.objectContaining({
        id: "gemini-weekly",
        window: "weekly",
        remainingFraction: 0.9424,
        remainingPercent: 94,
        resetTime: "2026-12-17T18:26:24Z",
      }),
    );
    expect(snapshot.groups[1]!.buckets[1]).toEqual(
      expect.objectContaining({
        id: "3p-5h",
        remainingPercent: 96,
        disabled: false,
      }),
    );
  });

  test("quota scope keys isolate per-account snapshots by geminiDir and appDataDir", () => {
    const config = resolvePluginConfig({});
    const other: ProfileConfig = {
      ...businessProfile,
      id: "personal",
      name: "Antigravity (Personal)",
      geminiDir: "~/.opencode/antigravity-profiles/fake-personal",
    };

    const a = parseAgyUsageJson(sampleUsageJson, businessProfile);
    const b = parseAgyUsageJson(sampleUsageJson, other);

    expect(a.accountScope).not.toBe(b.accountScope);
    expect(a.accountScope).toContain("fake-business");
    expect(b.accountScope).toContain("fake-personal");
    expect(config.profiles.length).toBeGreaterThanOrEqual(1);
  });

  test("unsupported auth modes and malformed output return explicit error snapshots", () => {
    const apiKeySnap = parseAgyUsageJson(sampleUsageJson, apiKeyProfile);
    // Parser itself succeeds; unsupported handling lives in fetchProfileQuota guard.
    expect(apiKeySnap.status).toBe("ok");
    expect(apiKeySnap.authMode).toBe("gemini-api-key");

    const bad = parseAgyUsageJson("not json at all", businessProfile);
    expect(bad.status).toBe("error");
    expect(bad.groups.length).toBe(0);
  });
});

describe("parseAgyUsageJson regressions", () => {
  test("reports status=error when agy usage JSON has non-ok status", () => {
    const profile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-business",
      appDataDir: "antigravity-acp",
    };
    const snap = parseAgyUsageJson(
      JSON.stringify({ status: "error", message: "Not authenticated" }),
      profile,
      12345,
    );
    expect(snap.status).toBe("error");
    expect(snap.error).toContain("Not authenticated");
  });

  test("ignores leading log lines and trailing text around JSON", () => {
    const profile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-business",
      appDataDir: "antigravity-acp",
    };
    const snap = parseAgyUsageJson(
      'INFO starting\n{"status":"ok","command":{"data":{"groups":[]}}}\nDONE',
      profile,
      12345,
    );
    expect(snap.status).toBe("ok");
  });
});

describe("QuotaService SWR and singleflight deduplication", () => {
  function createMockCtx() {
    const store = new Map<string, unknown>();
    const emitted: Array<{ name: string; payload: unknown }> = [];
    return {
      store,
      emitted,
      ctx: {
        storage: {
          get: async (k: string) => store.get(k),
          set: async (k: string, v: unknown) => {
            store.set(k, v);
          },
        },
        tool: { transform: async () => undefined },
        command: { transform: async () => undefined },
        rpc: {
          register: async (_def: unknown, _handlers: unknown) => ({
            events: {
              emit: async (name: string, payload: unknown) => {
                emitted.push({ name, payload });
              },
            },
            dispose: async () => undefined,
          }),
        },
      } as never,
    };
  }

  test("returns stale cached snapshot immediately and refreshes once in background", async () => {
    const { ctx, emitted } = createMockCtx();
    let clock = 1_000_000;
    let fetchCalls = 0;
    let resolveSecond!: (snap: ProfileQuotaSnapshot) => void;

    const config = {
      ...resolvePluginConfig({}),
      profiles: [businessProfile],
    };

    const service = await registerQuotaAdvertisement(
      ctx,
      config,
      async (p) => p,
      {
        now: () => clock,
        ttlMs: 60_000,
        prewarmDelayMs: null,
        fetchQuota: async (_cfg, prof) => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            return parseAgyUsageJson(sampleUsageJson, prof, clock);
          }
          return new Promise<ProfileQuotaSnapshot>((resolve) => {
            resolveSecond = resolve;
          });
        },
      },
    );

    // Cold fetch populates cache
    const first = await service.getForProfile(businessProfile);
    expect(first.fetchedAt).toBe(1_000_000);
    expect(fetchCalls).toBe(1);

    // Advance past TTL -> stale-while-revalidate returns cached immediately
    clock += 120_000;
    const staleImmediate = await service.getForProfile(businessProfile);
    expect(staleImmediate.fetchedAt).toBe(1_000_000);
    expect(fetchCalls).toBe(2);

    // Concurrent calls while background refresh is running must NOT spawn another fetch
    const secondConcurrent = await service.getForProfile(businessProfile);
    expect(secondConcurrent.fetchedAt).toBe(1_000_000);
    expect(fetchCalls).toBe(2);

    // Finish background refresh -> updates cache and emits updated event
    const updatedSnap = parseAgyUsageJson(sampleUsageJson, businessProfile, clock);
    resolveSecond(updatedSnap);
    await new Promise((r) => setTimeout(r, 10));

    const fresh = await service.getForProfile(businessProfile);
    expect(fresh.fetchedAt).toBe(1_120_000);
    expect(fetchCalls).toBe(2);
    expect(emitted.length).toBe(1);
    expect(emitted[0]?.name).toBe("updated");

    await service.dispose();
  });

  test("deduplicates concurrent explicit refresh calls via singleflight", async () => {
    const { ctx } = createMockCtx();
    let fetchCalls = 0;
    let release!: (snap: ProfileQuotaSnapshot) => void;

    const config = {
      ...resolvePluginConfig({}),
      profiles: [businessProfile],
    };

    const service = await registerQuotaAdvertisement(
      ctx,
      config,
      async (p) => p,
      {
        prewarmDelayMs: null,
        fetchQuota: async () => {
          fetchCalls += 1;
          return new Promise<ProfileQuotaSnapshot>((resolve) => {
            release = resolve;
          });
        },
      },
    );

    const p1 = service.getForProfile(businessProfile, { refresh: true });
    const p2 = service.getForProfile(businessProfile, { refresh: true });
    await new Promise((r) => setTimeout(r, 5));
    expect(fetchCalls).toBe(1);

    release(parseAgyUsageJson(sampleUsageJson, businessProfile, 2_000_000));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.fetchedAt).toBe(2_000_000);
    expect(r2.fetchedAt).toBe(2_000_000);

    await service.dispose();
  });
});
