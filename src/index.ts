/**
 * Worker entry point.
 *
 * The MCP server runs *stateless*: a fresh `McpServer` and transport are built
 * for each request and discarded afterwards. That is possible because every
 * tool here is a pure lookup with nothing to remember between calls, and it is
 * what lets the whole service run on a plain Worker — no Durable Object, and so
 * no Workers Paid requirement.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { SERVER_NAME, SERVER_VERSION, createServer } from "./mcp";
import type { Env } from "./types";
import { landingPage } from "./landing";

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers":
    "content-type, authorization, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    // Omitting sessionIdGenerator selects stateless mode: no session table to
    // keep, so any Worker isolate can serve any request.
    sessionIdGenerator: undefined,
    // Reply with a single JSON body rather than opening an SSE stream. These
    // tools never push server-initiated notifications, so a stream would buy
    // nothing and would need to be kept open across the response boundary.
    enableJsonResponse: true,
  });

  const server = createServer(env);
  await server.connect(transport);

  return transport.handleRequest(request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    if (url.pathname === "/mcp") {
      try {
        return withCors(await handleMcp(request, env));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return withCors(
          Response.json(
            {
              jsonrpc: "2.0",
              error: { code: -32603, message: `Internal error: ${message}` },
              id: null,
            },
            { status: 500 },
          ),
        );
      }
    }

    if (url.pathname === "/health") {
      const meta = await env.RFC_INDEX.get<Record<string, unknown>>("meta:v1", "json");
      return withCors(
        Response.json({
          status: "ok",
          server: SERVER_NAME,
          version: SERVER_VERSION,
          index: meta ?? { present: false },
        }),
      );
    }

    if (url.pathname === "/") {
      return withCors(
        new Response(landingPage(url.origin), {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }

    return withCors(new Response("Not found", { status: 404 }));
  },
};
