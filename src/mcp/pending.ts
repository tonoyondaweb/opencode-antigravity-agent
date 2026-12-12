export type McpToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource";
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string;
        readonly blob?: string;
        readonly text?: string;
      };
    };

export interface McpToolCallResult {
  readonly isError?: boolean;
  readonly content: readonly McpToolContent[];
}

export interface DispatchedToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly input: string;
}

interface PendingEntry {
  readonly callId: string;
  readonly toolName: string;
  readonly deferred: PromiseWithResolvers<McpToolCallResult>;
}

/**
 * Coordinates pausing an in-flight HTTP MCP `tools/call` request from `agy acp`
 * while OpenCode executes the tool natively (with OpenCode permissions, diffs, and DB logging),
 * then resolves the paused MCP request once OpenCode submits the `tool-result` in the next `doStream`.
 */
export class PendingTools {
  private readonly entries = new Map<string, PendingEntry>();
  private listener?: (call: DispatchedToolCall) => void;
  private counter = 0;

  onToolCall(listener: ((call: DispatchedToolCall) => void) | undefined): void {
    this.listener = listener;
  }

  get hasPending(): boolean {
    return this.entries.size > 0;
  }

  get pendingCount(): number {
    return this.entries.size;
  }

  hasPendingId(callId: string): boolean {
    return this.entries.has(callId);
  }

  enqueue(toolName: string, rawArgs: unknown): Promise<McpToolCallResult> {
    const callId = `agy_tc_${++this.counter}_${Date.now().toString(36)}`;
    const deferred = Promise.withResolvers<McpToolCallResult>();
    this.entries.set(callId, { callId, toolName, deferred });

    const input = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
    this.listener?.({ callId, toolName, input });

    return deferred.promise;
  }

  resolve(callId: string, result: McpToolCallResult): boolean {
    const entry = this.entries.get(callId);
    if (!entry) return false;
    this.entries.delete(callId);
    entry.deferred.resolve(result);
    return true;
  }

  cancelExcept(keepIds: ReadonlySet<string>, reason = "Cancelled by user."): void {
    for (const [id, entry] of this.entries) {
      if (keepIds.has(id)) continue;
      this.entries.delete(id);
      entry.deferred.resolve({
        isError: true,
        content: [{ type: "text", text: reason }],
      });
    }
  }

  cancelAll(reason = "Cancelled by user."): void {
    for (const entry of this.entries.values()) {
      entry.deferred.resolve({
        isError: true,
        content: [{ type: "text", text: reason }],
      });
    }
    this.entries.clear();
  }
}
