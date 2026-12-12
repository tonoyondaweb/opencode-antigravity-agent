export const REQUEST_KIND_HEADER = "x-opencode-antigravity-kind";
export const SESSION_ID_HEADER = "x-opencode-antigravity-session";
export const FORK_SESSION_HEADER = "x-opencode-antigravity-fork";

export type RequestKind = "primary" | "compaction" | "generate" | "title" | "warming" | "other";

export function parseRequestKind(header?: string): RequestKind {
  if (
    header === "primary" ||
    header === "compaction" ||
    header === "generate" ||
    header === "title" ||
    header === "warming"
  ) {
    return header;
  }
  return "other";
}
