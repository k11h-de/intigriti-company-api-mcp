export class IntigritiApiError extends Error {
  readonly status: number;
  readonly body: string | unknown;
  readonly url: string;
  readonly method: string;

  constructor(opts: { status: number; body: string | unknown; url: string; method: string }) {
    const details = describeApiErrorBody(opts.body);
    super(`${opts.method} ${opts.url} -> ${opts.status}${details ? ` (${details})` : ""}`);
    this.name = "IntigritiApiError";
    this.status = opts.status;
    this.body = opts.body;
    this.url = opts.url;
    this.method = opts.method;
  }

  static isAuthError(err: unknown): err is IntigritiApiError {
    return err instanceof IntigritiApiError && err.status === 401;
  }
}

// ---------------------------------------------------------------------------
// describeApiErrorBody
//
// Extracts the actionable parts of an Intigriti error body, e.g.
//   {"title":"Bad request.","status":400,"code":"UNVALI001",
//    "extraParameters":{"closeReason":["Close Reason must be empty when ..."]}}
// → 'code UNVALI001; closeReason: Close Reason must be empty when ...'
//
// Only the `code` field and the string messages under `extraParameters` are
// surfaced — never the raw body, which may contain arbitrary (sensitive) data.
// Accepts a parsed object or a JSON string (e.g. application/problem+json that
// the client returned as text). Returns undefined when nothing usable is found.
// ---------------------------------------------------------------------------

export const MAX_ERROR_DETAIL_LENGTH = 500;
const MAX_CODE_LENGTH = 64;

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function describeApiErrorBody(body: unknown): string | undefined {
  let obj: unknown = body;
  if (typeof obj === "string") {
    const trimmed = obj.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const rec = obj as Record<string, unknown>;

  const parts: string[] = [];

  if (typeof rec.code === "string" && clean(rec.code)) {
    parts.push(`code ${truncate(clean(rec.code), MAX_CODE_LENGTH)}`);
  }

  const extra = rec.extraParameters;
  if (extra !== null && typeof extra === "object" && !Array.isArray(extra)) {
    for (const [key, val] of Object.entries(extra as Record<string, unknown>)) {
      const msgs = (Array.isArray(val) ? val : [val])
        .filter((m): m is string => typeof m === "string")
        .map(clean)
        .filter(Boolean);
      if (msgs.length > 0) {
        parts.push(`${clean(key)}: ${msgs.join(" / ")}`);
      }
    }
  }

  if (parts.length === 0) return undefined;
  return truncate(parts.join("; "), MAX_ERROR_DETAIL_LENGTH);
}
