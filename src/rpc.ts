import { Rpc } from "@opencode/plugin/rpc";
import type { ProfileQuotaSnapshot } from "./acp/quota.js";

export interface AntigravityQuotaListInput {
  readonly profileId?: string;
  readonly refresh?: boolean;
}

export interface AntigravityQuotaListOutput {
  readonly accounts: readonly ProfileQuotaSnapshot[];
  readonly fetchedAt: number;
}

export interface AntigravityQuotaUpdatedEvent {
  readonly profileId?: string;
  readonly fetchedAt: number;
}

/**
 * Portable OpenCode Plugin RPC definition for inspecting live Antigravity
 * account quotas from GUI panels, TUI plugins, or other server plugins without
 * duplicating `agy usage` invocations.
 */
export const AntigravityQuotaRpc = Rpc.define({
  id: "antigravity.quota",
  methods: {
    list: {
      input: {
        type: "object",
        properties: {
          profileId: { type: "string" },
          refresh: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          accounts: {
            type: "array",
            items: { type: "object" },
          },
          fetchedAt: { type: "number" },
        },
        required: ["accounts", "fetchedAt"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          profileId: { type: "string" },
          fetchedAt: { type: "number" },
        },
        required: ["fetchedAt"],
        additionalProperties: false,
      },
    },
  },
});
