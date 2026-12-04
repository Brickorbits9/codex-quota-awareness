#!/usr/bin/env node
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createQuotaMcpServer } from "./mcp.ts";

const bindAddress = "127.0.0.1";
const requestLimit = 64 * 1024;

function hashToken(token: string)
{
  return createHash("sha256").update(token).digest();
}

function hasBearerToken(header: string | undefined, expected: Buffer): boolean
{
  if (!header || header.slice(0, 7).toLowerCase() !== "bearer ") return false;
  return timingSafeEqual(hashToken(header.slice(7)), expected);
}

function rejectRequest(response: ServerResponse, status: number, message: string)
{
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }));
}

async function handleHttpRequest(request: IncomingMessage, response: ServerResponse, port: number, expectedToken: Buffer)
{
  response.setHeader("Cache-Control", "no-store");
  if (request.url !== "/mcp")
  {
    rejectRequest(response, 404, "Not found");
    return;
  }
  const host = request.headers.host?.toLowerCase();
  const allowedHosts = [`${bindAddress}:${port}`, `localhost:${port}`];
  if (port === 80) allowedHosts.push(bindAddress, "localhost");
  if (!host || !allowedHosts.includes(host) || request.headers.origin !== undefined)
  {
    rejectRequest(response, 403, "Forbidden host or origin");
    return;
  }
  if (!hasBearerToken(request.headers.authorization, expectedToken))
  {
    response.setHeader("WWW-Authenticate", "Bearer");
    rejectRequest(response, 401, "Bearer token required");
    return;
  }
  if (request.method !== "POST")
  {
    response.setHeader("Allow", "POST");
    rejectRequest(response, 405, "Method not allowed");
    return;
  }

  const server = createQuotaMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: requestLimit,
  });
  response.once("close", () => void server.close().catch(() => undefined));
  await server.connect(transport);
  await transport.handleRequest(request, response);
}

async function startHttp()
{
  const token = process.env.QUOTA_MCP_HTTP_TOKEN ?? "";
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token))
  {
    throw new Error("QUOTA_MCP_HTTP_TOKEN must be 32 to 256 URL-safe ASCII characters.");
  }
  const port = process.env.QUOTA_MCP_HTTP_PORT ?? "8765";
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535)
  {
    throw new Error("QUOTA_MCP_HTTP_PORT must be an integer from 0 to 65535.");
  }

  const expectedToken = hashToken(token);
  const listener = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 15000 }, (request, response) =>
  {
    const localPort = request.socket.localPort ?? Number(port);
    void handleHttpRequest(request, response, localPort, expectedToken).catch(() =>
    {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else rejectRequest(response, 500, "MCP request failed");
    });
  });
  const listening = once(listener, "listening");
  listener.listen(Number(port), bindAddress);
  await listening;
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Could not determine the MCP HTTP port.");
  console.error(`MCP HTTP listening on http://${bindAddress}:${address.port}/mcp`);

  for (const signal of ["SIGINT", "SIGTERM"] as const)
  {
    process.once(signal, () => listener.close());
  }
}

async function main()
{
  const [mode = "stdio-compat", ...args] = process.argv.slice(2);
  if (args.length || !["stdio", "stdio-compat", "desktop-settings", "http"].includes(mode))
  {
    throw new Error("Usage: quota-awareness-mcp [stdio|stdio-compat|desktop-settings|http]");
  }
  if (mode === "http")
  {
    await startHttp();
    return;
  }

  const server = createQuotaMcpServer(mode === "desktop-settings" ? "settings" : mode === "stdio-compat" ? "compat" : "full");
  const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize: requestLimit });
  await server.connect(transport);
  process.stdin.once("end", () => void server.close().catch(() => undefined));
}

main().catch(error =>
{
  console.error(error instanceof Error ? error.message : "Could not start the quota MCP server.");
  process.exitCode = 1;
});
