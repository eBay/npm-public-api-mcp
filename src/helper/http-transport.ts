import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { logger } from "./logger.js";

export const MCP_PATH = "/mcp";

export type TransportConfig =
  | { type: "stdio" }
  | { type: "http"; host: string; port: number };

/**
 * Read the transport settings from the environment
 */
export function resolveTransportConfig(env: Record<string, string | undefined> = process.env): TransportConfig {
  const type = env.EBAY_MCP_TRANSPORT?.trim().toLowerCase() || "stdio";
  if (type === "stdio") {
    return { type };
  }
  if (type !== "http") {
    throw new Error(`Invalid EBAY_MCP_TRANSPORT "${env.EBAY_MCP_TRANSPORT}": use "stdio" or "http"`);
  }

  const portValue = env.EBAY_MCP_PORT?.trim() || "3000";
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) {
    throw new Error(`Invalid EBAY_MCP_PORT "${portValue}": use a port from 1 to 65535`);
  }
  return { type, host: env.EBAY_MCP_HOST?.trim() || "127.0.0.1", port };
}

/**
 * Serve MCP over stateless Streamable HTTP, so that many clients can share one process
 * An McpServer accepts one transport at a time, so each request gets its own instance
 */
export async function startHttpServer(
  createServer: () => Promise<McpServer>,
  { host, port }: { host: string; port: number },
): Promise<Server> {
  // For a loopback host, this also rejects foreign Host headers (DNS rebinding)
  const app = createMcpExpressApp({ host });

  app.post(MCP_PATH, async (req: IncomingMessage & { body?: unknown }, res: ServerResponse) => {
    try {
      const server = await createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        server.close().catch((error) => logger.error("Error closing MCP server", error));
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error("Error handling MCP request", error);
      if (!res.headersSent) {
        sendError(res, 500, -32603, "Internal server error");
      }
    }
  });

  // Without sessions there is no server-initiated stream to open or session to delete
  app.all(MCP_PATH, (_req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Allow", "POST");
    sendError(res, 405, -32000, "Method not allowed");
  });

  return new Promise((resolve, reject) => {
    const httpServer: Server = app.listen(port, host);
    httpServer.once("listening", () => resolve(httpServer));
    httpServer.once("error", reject);
  });
}

function sendError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}
