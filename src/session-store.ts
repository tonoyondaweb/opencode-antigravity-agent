import type { SessionHistoryRecord } from "./sync/decide.js";

/**
 * Versioned persisted binding between an OpenCode session and its Antigravity ACP session.
 * Enables lossless `session/resume` across idle eviction, LRU eviction, reusable subagents,
 * OpenCode restarts, and cold session forks / compactions.
 */
export interface PersistedSessionBinding {
  readonly version: 1;
  readonly opencodeSessionId: string;
  readonly agySessionId: string;
  readonly profileKey: string;
  readonly cwd: string;
  readonly history: SessionHistoryRecord;
  readonly lastUsedTokens?: number;
  /** Loopback MCP port used when the session was created (rebound on `session/resume` for KV cache affinity). */
  readonly mcpPort?: number;
  /** Original appended system prompt passed to `session/new` (re-passed on `session/resume` for KV cache affinity). */
  readonly initialSystemPrompt?: string;
  /** Latest base system prompt delivered to this session (used to compute compact diffs on mode switches). */
  readonly lastSystemPrompt?: string;
  readonly updatedAt: number;
}

export interface SessionBindingStore {
  get(profileId: string, opencodeSessionId: string): Promise<PersistedSessionBinding | undefined>;
  set(profileId: string, binding: PersistedSessionBinding): Promise<void>;
  delete(profileId: string, opencodeSessionId: string): Promise<void>;
  clearProfile(profileId: string): Promise<void>;
}

export interface PluginStorageLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete?(key: string): Promise<void>;
}

const MAX_BINDINGS_PER_PROFILE = 200;

function storageKey(profileId: string): string {
  return `session-bindings:v1:${profileId}`;
}

function isValidBinding(value: unknown): value is PersistedSessionBinding {
  if (!value || typeof value !== "object") return false;
  const b = value as Record<string, unknown>;
  return (
    b.version === 1 &&
    typeof b.opencodeSessionId === "string" &&
    typeof b.agySessionId === "string" &&
    typeof b.profileKey === "string" &&
    typeof b.cwd === "string" &&
    typeof b.updatedAt === "number" &&
    typeof b.history === "object" &&
    b.history !== null &&
    Array.isArray((b.history as { groups?: unknown }).groups)
  );
}

/**
 * Persists session bindings in OpenCode plugin storage (`ctx.storage`), serialized per
 * profile to avoid read-modify-write races and bounded to the most recent 200 sessions.
 */
export function createPluginSessionBindingStore(storage: PluginStorageLike): SessionBindingStore {
  const profileQueues = new Map<string, Promise<unknown>>();

  function serialize<T>(profileId: string, fn: () => Promise<T>): Promise<T> {
    const prev = profileQueues.get(profileId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    profileQueues.set(profileId, next);
    void next.finally(() => {
      if (profileQueues.get(profileId) === next) {
        profileQueues.delete(profileId);
      }
    });
    return next;
  }

  async function readMap(profileId: string): Promise<Record<string, PersistedSessionBinding>> {
    const raw = await storage.get(storageKey(profileId)).catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, PersistedSessionBinding> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (isValidBinding(v)) out[k] = v;
    }
    return out;
  }

  return {
    async get(profileId, opencodeSessionId) {
      const map = await readMap(profileId);
      return map[opencodeSessionId];
    },

    set(profileId, binding) {
      return serialize(profileId, async () => {
        const map = await readMap(profileId);
        map[binding.opencodeSessionId] = binding;
        const entries = Object.entries(map);
        if (entries.length > MAX_BINDINGS_PER_PROFILE) {
          entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
          const trimmed: Record<string, PersistedSessionBinding> = {};
          for (const [k, v] of entries.slice(0, MAX_BINDINGS_PER_PROFILE)) {
            trimmed[k] = v;
          }
          await storage.set(storageKey(profileId), trimmed).catch(() => undefined);
          return;
        }
        await storage.set(storageKey(profileId), map).catch(() => undefined);
      });
    },

    delete(profileId, opencodeSessionId) {
      return serialize(profileId, async () => {
        const map = await readMap(profileId);
        if (!(opencodeSessionId in map)) return;
        delete map[opencodeSessionId];
        await storage.set(storageKey(profileId), map).catch(() => undefined);
      });
    },

    clearProfile(profileId) {
      return serialize(profileId, async () => {
        if (storage.delete) {
          await storage.delete(storageKey(profileId)).catch(() => undefined);
        } else {
          await storage.set(storageKey(profileId), {}).catch(() => undefined);
        }
      });
    },
  };
}

/** In-memory `SessionBindingStore` for unit tests. */
export function createMemorySessionBindingStore(): SessionBindingStore {
  const byProfile = new Map<string, Map<string, PersistedSessionBinding>>();
  return {
    async get(profileId, opencodeSessionId) {
      return byProfile.get(profileId)?.get(opencodeSessionId);
    },
    async set(profileId, binding) {
      let m = byProfile.get(profileId);
      if (!m) {
        m = new Map();
        byProfile.set(profileId, m);
      }
      m.set(binding.opencodeSessionId, binding);
    },
    async delete(profileId, opencodeSessionId) {
      byProfile.get(profileId)?.delete(opencodeSessionId);
    },
    async clearProfile(profileId) {
      byProfile.delete(profileId);
    },
  };
}
