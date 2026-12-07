#!/usr/bin/env node
import { createRequire } from "node:module";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

import { loadConfig } from "./config.js";
import { resolveTokenSource } from "./auth/resolver.js";
import { createClient, type IntigritiClient } from "./client.js";
import { IntigritiApiError, describeApiErrorBody } from "./errors.js";
import type { AnyToolDef } from "./tools/types.js";

import { submissionsTools } from "./tools/submissions.js";
import { programsTools } from "./tools/programs.js";
import { programUpdatesTools } from "./tools/program-updates.js";
import { rewardSystemTools } from "./tools/reward-system.js";
import { companyAssetsTools } from "./tools/company-assets.js";
import { groupsTools } from "./tools/groups.js";
import { userTools } from "./tools/user.js";
import { payoutsTools } from "./tools/payouts.js";
import { submissionTypesTools } from "./tools/submission-types.js";

// ---------------------------------------------------------------------------
// Package metadata — read once at module scope.
// ---------------------------------------------------------------------------

const _require = createRequire(import.meta.url);
const pkg = _require("../package.json") as { name: string; version: string };
const SERVER_NAME = pkg.name;
const SERVER_VERSION = pkg.version;

// ---------------------------------------------------------------------------
// All tool descriptors, in one flat array.
// ---------------------------------------------------------------------------

export const ALL_TOOLS: AnyToolDef[] = [
  ...submissionsTools,
  ...programsTools,
  ...programUpdatesTools,
  ...rewardSystemTools,
  ...companyAssetsTools,
  ...groupsTools,
  ...userTools,
  ...payoutsTools,
  ...submissionTypesTools,
];

// ---------------------------------------------------------------------------
// Uniform output envelope for every tool.
// ---------------------------------------------------------------------------

// v1: uniform envelope; per-tool narrow output schemas are a future enhancement.
const RESULT_OUTPUT_SHAPE = { data: z.unknown() };

// ---------------------------------------------------------------------------
// hintForStatus — short, generic hint appended to API error messages.
// Kept narrow on purpose: only statuses where the raw code is genuinely
// ambiguous get a hint. Anything else returns undefined and the caller
// emits the bare "status / method / url" line.
// ---------------------------------------------------------------------------

function hintForStatus(status: number): string | undefined {
  switch (status) {
    case 401:
      return "authentication failed; the token may be expired or invalid — re-run intigriti-mcp-login";
    case 403:
      return "forbidden — may be insufficient permissions or a submission-state restriction (e.g. assign/possible-groups are blocked while a submission is in Triage; validate it first via update_state with statusTrigger=2). If list calls succeed but a single-submission call returns 403, the submission code is likely incomplete: codes always include the program prefix (e.g. PROGRAM-0ZJN6RIG, not 0ZJN6RIG) — take the full code from a list/search result";
    case 429:
      return "rate limited by the API; the client retries once automatically — try again shortly";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// wrapHandler — pure helper; exported for unit-testing.
//
// Returns the registerTool callback for a given tool descriptor + client.
// On success: { structuredContent: { data }, content: [{ type:"text", text }] }
// On error:   { isError: true, content: [{ type:"text", text: safeMessage }] }
// ---------------------------------------------------------------------------

export function wrapHandler(toolDef: AnyToolDef, client: IntigritiClient) {
  return async (args: unknown) => {
    try {
      const result = await toolDef.handler(args, client);
      return {
        structuredContent: { data: result },
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (err) {
      let text: string;
      if (err instanceof IntigritiApiError) {
        // Never dump err.body — it may contain secrets. Only the whitelisted
        // `code` and `extraParameters` messages are surfaced.
        text = `Intigriti API error ${err.status} on ${err.method} ${err.url}`;
        const details = describeApiErrorBody(err.body);
        if (details) {
          text += ` [${details}]`;
        }
        const hint = hintForStatus(err.status);
        if (hint) {
          text += ` — ${hint}`;
        }
      } else {
        text = err instanceof Error ? err.message : String(err);
      }
      return {
        isError: true as const,
        content: [{ type: "text" as const, text }],
      };
    }
  };
}

// ---------------------------------------------------------------------------
// buildServer — constructs and wires up the McpServer.
// Separated from main() so tests can call it without spawning a transport.
// ---------------------------------------------------------------------------

export function buildServer(client: IntigritiClient): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
  );

  for (const toolDef of ALL_TOOLS) {
    server.registerTool(
      toolDef.name,
      {
        description: toolDef.description,
        // SDK registerTool expects a raw Zod shape, not a full ZodObject.
        // All our schemas are z.object({}).strict() so .shape is always safe.
        inputSchema: (toolDef.inputSchema as z.ZodObject<z.ZodRawShape>).shape,
        outputSchema: RESULT_OUTPUT_SHAPE,
        annotations: toolDef.annotations as ToolAnnotations,
      },
      wrapHandler(toolDef, client),
    );
  }

  return server;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const config = loadConfig();
  const tokenSource = await resolveTokenSource(config);
  const client = createClient({ baseUrl: config.baseUrl, tokenSource });

  const server = buildServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[${SERVER_NAME}] fatal: ${message}\n`);
  process.exitCode = 1;
});
