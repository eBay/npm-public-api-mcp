import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveTransportConfig, startHttpServer } from "./http-transport.js";

vi.mock("./logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("resolveTransportConfig", () => {
  it("defaults to stdio", () => {
    expect(resolveTransportConfig({})).toEqual({ type: "stdio" });
    expect(resolveTransportConfig({ EBAY_MCP_TRANSPORT: " " })).toEqual({ type: "stdio" });
  });

  it("ignores the port for stdio", () => {
    expect(resolveTransportConfig({ EBAY_MCP_PORT: "bad" })).toEqual({ type: "stdio" });
  });

  it("listens on loopback by default for http", () => {
    expect(resolveTransportConfig({ EBAY_MCP_TRANSPORT: "HTTP" })).toEqual({
      type: "http", host: "127.0.0.1", port: 3000,
    });
  });

  it("reads the host and port", () => {
    expect(resolveTransportConfig({
      EBAY_MCP_TRANSPORT: "http", EBAY_MCP_HOST: "::1", EBAY_MCP_PORT: "8743",
    })).toEqual({ type: "http", host: "::1", port: 8743 });
  });

  it("rejects an unknown transport", () => {
    expect(() => resolveTransportConfig({ EBAY_MCP_TRANSPORT: "sse" })).toThrow("EBAY_MCP_TRANSPORT");
  });

  it.each(["0", "65536", "80a", "-1", "1.5"])("rejects port %s", (port) => {
    expect(() => resolveTransportConfig({ EBAY_MCP_TRANSPORT: "http", EBAY_MCP_PORT: port }))
      .toThrow("EBAY_MCP_PORT");
  });
});

describe("startHttpServer", () => {
  let httpServer: Server;
  let port: number;
  let createServer: ReturnType<typeof vi.fn<() => Promise<McpServer>>>;

  beforeEach(async () => {
    createServer = vi.fn(async () => {
      const server = new McpServer({ name: "test", version: "1.0.0" });
      server.registerTool("echo", { inputSchema: { text: z.string() } }, async ({ text }) => ({
        content: [{ type: "text" as const, text }],
      }));
      return server;
    });
    httpServer = await startHttpServer(createServer, { host: "127.0.0.1", port: 0 });
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    httpServer.closeAllConnections();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  function send(method: string, headers: Record<string, string> = {}): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
  }

  it("serves concurrent clients and returns each its own result", async () => {
    const texts = Array.from({ length: 10 }, (_, i) => `client ${i}`);
    const results = await Promise.all(texts.map(async (text) => {
      const client = new Client({ name: "test-client", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const result = await client.callTool({ name: "echo", arguments: { text } });
      await client.close();
      return result.content;
    }));
    expect(results).toEqual(texts.map((text) => [{ type: "text", text }]));
  });

  it("rejects a foreign Host header", async () => {
    expect(await send("POST", { Host: "example.com", "Content-Type": "application/json" })).toBe(403);
    expect(createServer).not.toHaveBeenCalled();
  });

  it.each(["GET", "DELETE"])("answers %s with 405", async (method) => {
    expect(await send(method)).toBe(405);
  });

  it("answers 500 when the server cannot be created", async () => {
    createServer.mockRejectedValueOnce(new Error("failed"));
    expect(await send("POST", { "Content-Type": "application/json" })).toBe(500);
  });

  it("rejects when the port is in use", async () => {
    await expect(startHttpServer(createServer, { host: "127.0.0.1", port }))
      .rejects.toMatchObject({ code: "EADDRINUSE" });
  });
});
