import { readFile } from "node:fs/promises";
import type { TokenSource } from "./auth/resolver.js";
import { IntigritiApiError } from "./errors.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ClientOptions {
  baseUrl: string;
  tokenSource: TokenSource;
  fetchImpl?: typeof fetch;
  /** Milliseconds to wait before the single retry on 429/403. Default: 30_000. */
  retryDelayMs?: number;
  /** Pluggable sleep for tests. Default: real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestArgs {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  pathParams?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  multipart?: {
    fieldName: string;
    filePath: string;
    filename?: string;
    contentType?: string;
  };
  /**
   * How to decode the response body.
   *   - "auto" (default): JSON if content-type says so, otherwise text.
   *   - "binary": return a Buffer of the raw bytes; required for endpoints
   *     that send `application/pdf`, `text/csv`, etc., regardless of what
   *     the OpenAPI spec advertises (some Intigriti export endpoints declare
   *     `application/json` but actually return raw binary).
   */
  responseType?: "auto" | "binary";
}

export interface IntigritiClient {
  request<T = unknown>(args: RequestArgs): Promise<T>;
  requestRaw(args: RequestArgs): Promise<{ status: number; body: unknown }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildUrl(
  baseUrl: string,
  path: string,
  pathParams: Record<string, string | number> | undefined,
  query: Record<string, string | number | boolean | undefined> | undefined
): string {
  // 1. Substitute {placeholders}
  let resolvedPath = path.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const val = pathParams?.[key];
    if (val === undefined) {
      throw new Error(
        `URL placeholder {${key}} has no matching value in pathParams`
      );
    }
    return encodeURIComponent(String(val));
  });

  // 2. Build query string
  const qs = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) {
        qs.append(k, String(v));
      }
    }
  }

  const qsStr = qs.toString();
  const full = `${baseUrl}${resolvedPath}`;
  return qsStr ? `${full}?${qsStr}` : full;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Response reading
// ---------------------------------------------------------------------------

async function readResponseBody(
  resp: Response,
  responseType: "auto" | "binary" = "auto"
): Promise<unknown> {
  if (resp.status === 204) return null;

  // Only honour "binary" on a successful response. Errors are virtually
  // always JSON or text and need to be readable in IntigritiApiError.
  if (responseType === "binary" && resp.ok) {
    // Read as raw bytes — never go through resp.text(), which would
    // UTF-8-decode arbitrary binary and replace invalid bytes with U+FFFD.
    const buf = Buffer.from(await resp.arrayBuffer());
    return buf.length > 0 ? buf : null;
  }

  const ct = resp.headers.get("content-type") ?? "";
  const text = await resp.text();
  if (!text) return null;

  // Matches application/json and structured-syntax variants such as
  // application/problem+json (RFC 7807 error bodies).
  if (/[/+]json\b/i.test(ct)) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // Malformed JSON: on an error response we still want the status to
      // surface as IntigritiApiError instead of a bare SyntaxError.
      if (!resp.ok) return text;
      throw new Error(
        `Intigriti API returned malformed JSON (status ${resp.status}, content-type ${ct})`
      );
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// Core fetch wrapper
// ---------------------------------------------------------------------------

function buildInit(
  method: string,
  token: string,
  body: unknown,
  multipart: RequestArgs["multipart"],
  fileBuffer?: Buffer
): RequestInit {
  if (body !== undefined && multipart !== undefined) {
    throw new Error(
      "body and multipart are mutually exclusive — set at most one"
    );
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    return { method, headers, body: JSON.stringify(body) };
  }

  if (multipart !== undefined) {
    const buf = fileBuffer! as unknown as ArrayBuffer;
    const blob = new Blob([buf], {
      type: multipart.contentType ?? "application/octet-stream",
    });
    const fd = new FormData();
    fd.append(multipart.fieldName, blob, multipart.filename ?? "upload");
    // Do NOT set Content-Type manually — fetch sets it with boundary automatically
    return { method, headers, body: fd };
  }

  return { method, headers };
}

// ---------------------------------------------------------------------------
// createClient
// ---------------------------------------------------------------------------

export function createClient(opts: ClientOptions): IntigritiClient {
  const fetchFn = opts.fetchImpl ?? fetch;
  const retryDelayMs = opts.retryDelayMs ?? 30_000;
  const sleepFn = opts.sleep ?? defaultSleep;

  /**
   * Shared retry/refresh path used by both `request` and `requestRaw`.
   * Returns the final `{ resp, body }` after applying:
   *   1. One retry on 429/403 (with `retryDelayMs` delay).
   *   2. One token refresh + retry on 401 (when `tokenSource.refresh` exists).
   */
  async function executeWithRetryAndRefresh(
    args: RequestArgs,
    url: string
  ): Promise<{ resp: Response; body: unknown }> {
    const fileBuffer = args.multipart ? await readFile(args.multipart.filePath) : undefined;

    // Inner helper: one attempt + one 429/403 retry with the same token.
    async function attemptWithRetry(token: string): Promise<Response> {
      const init = buildInit(args.method, token, args.body, args.multipart, fileBuffer);
      let resp = await fetchFn(url, init);

      if (resp.status === 429 || resp.status === 403) {
        await sleepFn(retryDelayMs);
        const retryInit = buildInit(args.method, token, args.body, args.multipart, fileBuffer);
        resp = await fetchFn(url, retryInit);
      }

      return resp;
    }

    let token = await opts.tokenSource.getAccessToken();
    let resp = await attemptWithRetry(token);

    // Handle 401 with optional refresh
    if (resp.status === 401 && opts.tokenSource.refresh) {
      await opts.tokenSource.refresh();
      token = await opts.tokenSource.getAccessToken();
      resp = await attemptWithRetry(token);
    }

    const body = await readResponseBody(resp, args.responseType);
    return { resp, body };
  }

  async function requestRaw(
    args: RequestArgs
  ): Promise<{ status: number; body: unknown }> {
    const url = buildUrl(opts.baseUrl, args.path, args.pathParams, args.query);
    const { resp, body } = await executeWithRetryAndRefresh(args, url);
    return { status: resp.status, body };
  }

  async function request<T = unknown>(args: RequestArgs): Promise<T> {
    const url = buildUrl(opts.baseUrl, args.path, args.pathParams, args.query);
    const { resp, body } = await executeWithRetryAndRefresh(args, url);

    // Handle 401 throw (no refresh, or refresh didn't help)
    if (resp.status === 401) {
      throw new IntigritiApiError({ status: 401, body, url, method: args.method });
    }

    if (!resp.ok) {
      throw new IntigritiApiError({ status: resp.status, body, url, method: args.method });
    }

    return body as T;
  }

  return { request, requestRaw };
}

// ---------------------------------------------------------------------------
// decodeBase64Field
// ---------------------------------------------------------------------------

export function decodeBase64Field(
  obj: unknown,
  field: string
): { bytes: Buffer; mimeType?: string } {
  const record = obj as Record<string, unknown>;
  const raw = record[field];

  if (typeof raw !== "string") {
    throw new Error(
      `decodeBase64Field: field "${field}" is not a string (got ${typeof raw})`
    );
  }

  const bytes = Buffer.from(raw, "base64");

  const mimeType =
    typeof record["mimeType"] === "string"
      ? record["mimeType"]
      : typeof record["contentType"] === "string"
        ? record["contentType"]
        : typeof record["type"] === "string"
          ? record["type"]
          : undefined;

  return { bytes, mimeType };
}
