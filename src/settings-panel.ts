import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { patchQuotaSettings, quotaSettingsPatch, readQuotaSettings } from "./settings.ts";

const host = "127.0.0.1";
const maxBody = 1024;
const run = promisify(execFile);

function json(response: ServerResponse, code: number, payload: unknown)
{
  response.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function authorized(request: IncomingMessage, secret: Buffer, origin: string)
{
  if (request.headers.origin !== undefined && request.headers.origin !== origin) return false;
  if (request.method === "PATCH" && request.headers.origin !== origin) return false;
  const actual = Buffer.from(request.headers.authorization ?? "");
  return actual.length === secret.length && timingSafeEqual(actual, secret);
}

async function patchSettings(request: IncomingMessage, response: ServerResponse, directory: string)
{
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
  {
    return json(response, 415, { error: "需要 JSON 请求。" });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }))
  {
    size += chunk.length;
    if (size > maxBody)
    {
      request.resume();
      return json(response, 413, { error: "设置请求超出大小限制。" });
    }
    chunks.push(chunk);
  }
  let input: unknown;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return json(response, 400, { error: "无效的设置请求。" }); }
  const change = quotaSettingsPatch.safeParse(input);
  if (!change.success) return json(response, 422, { error: "无效的设置值。" });
  return json(response, 200, patchQuotaSettings(change.data, directory));
}

export async function serveSettingsPanel(directory: string)
{
  const html = await readFile(new URL(import.meta.resolve("#quota-settings-panel")), "utf8");
  const token = randomBytes(24).toString("base64url");
  const secret = Buffer.from(`Bearer ${token}`);
  const server = createServer({ headersTimeout: 5000, requestTimeout: 8000 }, (request, response) =>
  {
    const authority = `${host}:${request.socket.localPort}`;
    const origin = `http://${authority}`;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    if (request.headers.host !== authority) return json(response, 403, { error: "无效的面板地址。" });
    if (request.method === "GET" && request.url === "/")
    {
      response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return response.end(html);
    }
    if (request.url !== "/settings") return json(response, 404, { error: "找不到该页面。" });
    if (!authorized(request, secret, origin)) return json(response, 403, { error: "面板会话无效。" });
    const failed = () =>
    {
      if (!response.headersSent && !response.destroyed) json(response, 500, { error: "无法访问额度感知设置。" });
    };
    if (request.method === "PATCH") return void patchSettings(request, response, directory).catch(failed);
    if (request.method === "GET")
    {
      try { return json(response, 200, readQuotaSettings(directory)); }
      catch { return failed(); }
    }
    response.setHeader("Allow", "GET, PATCH");
    return json(response, 405, { error: "请求方法不受支持。" });
  });
  const listening = once(server, "listening");
  server.listen(0, host);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string")
  {
    server.close();
    throw new Error("无法启动额度感知设置面板。");
  }
  return { server, url: `http://${host}:${address.port}/#${token}` };
}

export async function openSettingsPanel(directory: string, printOnly: boolean)
{
  const { url } = await serveSettingsPanel(directory);
  console.log(`额度感知设置 ${url}`);
  console.log("按 Ctrl+C 关闭面板。");
  if (printOnly) return;
  const command = process.platform === "darwin" ? "/usr/bin/open" : "xdg-open";
  await run(command, [url]).catch(() => console.log("请在本机浏览器打开上面的地址。"));
}
