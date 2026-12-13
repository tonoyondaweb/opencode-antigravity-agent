export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface JsonRpcNotification {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: unknown;
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities?: {
    readonly loadSession?: boolean;
    readonly promptCapabilities?: {
      readonly image?: boolean;
      readonly audio?: boolean;
      readonly embeddedContext?: boolean;
    };
    readonly sessionCapabilities?: {
      readonly resume?: Record<string, unknown>;
      readonly close?: Record<string, unknown>;
      readonly load?: Record<string, unknown>;
      readonly list?: Record<string, unknown>;
      readonly fork?: Record<string, unknown>;
    };
    readonly mcpCapabilities?: {
      readonly http?: boolean;
    };
    readonly _meta?: {
      readonly antigravity?: {
        readonly tier?: boolean;
        readonly systemPrompt?: { readonly append?: boolean };
        readonly autoReview?: boolean;
      };
    };
  };
  readonly agentInfo?: {
    readonly name: string;
    readonly version: string;
  };
  readonly authMethods?: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
  }[];
}

export interface AcpModelOption {
  readonly modelId: string;
  readonly name: string;
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: string;
  readonly currentValue?: string;
  readonly options?: readonly {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
  }[];
}

export interface AcpSessionResult {
  readonly sessionId: string;
  readonly models?: {
    readonly availableModels: readonly AcpModelOption[];
    readonly currentModelId?: string;
  };
  readonly modes?: {
    readonly currentModeId?: string;
    readonly availableModes: readonly {
      readonly id: string;
      readonly name: string;
      readonly description?: string;
    }[];
  };
  readonly configOptions?: readonly AcpConfigOption[];
  readonly _meta?: {
    readonly antigravity?: {
      readonly tier?: {
        readonly name: string;
        readonly id: string;
        readonly upgradeUri?: string;
      };
    };
  };
}

export interface AcpHttpMcpServer {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export type AcpPromptBlock =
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

export interface AcpPromptUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
}

export interface AcpPromptResult {
  readonly stopReason: string;
  readonly usage?: AcpPromptUsage;
}

export type AcpSessionUpdate =
  | {
      readonly sessionUpdate: "agent_message_chunk";
      readonly messageId?: string;
      readonly content?: { readonly type?: string; readonly text?: string };
    }
  | {
      readonly sessionUpdate: "agent_thought_chunk";
      readonly messageId?: string;
      readonly content?: { readonly type?: string; readonly text?: string };
    }
  | {
      readonly sessionUpdate: "usage_update";
      readonly used: number;
      readonly size: number;
    }
  | {
      readonly sessionUpdate: "tool_call";
      readonly toolCallId: string;
      readonly title?: string;
      readonly kind?: string;
      readonly status?: string;
      readonly rawInput?: unknown;
    }
  | {
      readonly sessionUpdate: "tool_call_update";
      readonly toolCallId: string;
      readonly status?: string;
      readonly rawOutput?: unknown;
    }
  | {
      readonly sessionUpdate: string;
      readonly [key: string]: unknown;
    };
