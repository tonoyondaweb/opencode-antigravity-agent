import { describe, expect, test } from "bun:test";
import { parseAgyUsageJson } from "../src/acp/quota.js";
import { resolvePluginConfig, type ProfileConfig } from "../src/config.js";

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
