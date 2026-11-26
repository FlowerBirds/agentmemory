// MCP Streamable HTTP transport.
//
// The daemon already exposes the MCP tool surface over REST
// (/agentmemory/mcp/tools, /agentmemory/mcp/call, ...). Those routes speak
// REST, not the MCP JSON-RPC protocol, so a client configured with
// `"type": "http"` cannot use them. This module adds a real MCP endpoint on
// the same port: POST a JSON-RPC message, get a JSON-RPC response back.
//
// The transport is stateless. It never assigns a Mcp-Session-Id, never opens a
// GET event stream, and rejects DELETE with 405. agentmemory's MCP surface is
// request/response only -- it has no server-initiated messages to push -- so
// sessions would buy nothing here. It also means several clients can share
// the endpoint without any shared state to coordinate.

import type { IIIClient } from "iii-sdk";
import type { HttpRequest } from "@iii-dev/helpers/http";
import { checkAuth } from "../triggers/api.js";
import { VERSION } from "../version.js";
import {
  AML_TOOL_DEFS,
  amlTarget,
  isAmlAlias,
  translateAmlArguments,
} from "./aml-aliases.js";
import {
  MCP_SERVER_INSTRUCTIONS,
  negotiateProtocolVersion,
} from "./protocol.js";
import {
  JsonRpcError,
  processLine,
  type JsonRpcResponse,
  type RequestHandler,
} from "./transport.js";

export type McpResponse = {
  status_code: number;
  headers?: Record<string, string>;
  body: unknown;
};

// Canonical endpoint, plus the bare `/mcp` alias that MCP clients reach for
// by convention.
export const MCP_STREAMABLE_PATH = "/agentmemory/mcp";
export const MCP_STREAMABLE_ALIAS_PATH = "/mcp";

export type StreamableHttpDeps = {
  sdk: IIIClient;
  secret?: string;
};

const JSON_CONTENT_TYPE = "application/json";

type HeaderBag = Record<string, string | string[] | undefined>;

function readHeader(headers: HeaderBag | undefined, name: string): string {
  const value = headers?.[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.join(", ");
  return "";
}

// The spec asks clients to send "Accept: application/json, text/event-stream".
// We only ever answer with JSON, so a client that names JSON (or sends a
// wildcard, or names nothing) is served; only a client that explicitly
// refuses both is turned away.
function acceptsJsonResponse(accept: string): boolean {
  const trimmed = accept.trim();
  if (!trimmed) return true;
  const lowered = trimmed.toLowerCase();
  if (lowered.includes("*/*")) return true;
  return (
    lowered.includes(JSON_CONTENT_TYPE) || lowered.includes("text/event-stream")
  );
}

function bodyToText(body: unknown): string {
  if (typeof body === "string") return body;
  if (body === undefined || body === null) return "";
  if (Buffer.isBuffer(body)) return body.toString("utf8");
  try {
    return JSON.stringify(body);
  } catch {
    return "";
  }
}

function errorMessage(body: unknown): string {
  if (body && typeof body === "object" && "error" in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === "string") return error;
  }
  if (typeof body === "string") return body;
  try {
    return JSON.stringify(body ?? "");
  } catch {
    return String(body);
  }
}

// A tool that fails is a tool error, not a protocol error: MCP clients render
// `isError` results far better than a JSON-RPC error they treat as a broken
// session. This mirrors how the plugin bridge reports failures.
function toolErrorResult(body: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    isError: true,
    content: [{ type: "text", text: errorMessage(body) }],
  };
}

function resourceUri(resource: unknown): string {
  if (!resource || typeof resource !== "object") return "";
  const uri = (resource as { uri?: unknown }).uri;
  return typeof uri === "string" ? uri : "";
}

async function triggerMcp(
  sdk: IIIClient,
  functionId: string,
  payload: Record<string, unknown>,
): Promise<McpResponse> {
  const result = await sdk.trigger({ function_id: functionId, payload });
  return (result ?? { status_code: 500, body: null }) as McpResponse;
}

function objectParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

type MessageShape = {
  ok: boolean;
  id: string | number | null;
  notification: boolean;
};

// processLine stays silent for a malformed request whose id is missing or of
// the wrong type, because a stdio stream must not answer something that looks
// like a notification. Over HTTP that silence would be indistinguishable from
// an accepted notification, so the shape is checked up front and a bad
// message is answered with 400 instead of 202.
function classifyMessage(parsed: unknown): MessageShape {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, id: null, notification: false };
  }
  const raw = parsed as { jsonrpc?: unknown; method?: unknown; id?: unknown };
  const hasValidId =
    typeof raw.id === "string" ||
    typeof raw.id === "number" ||
    raw.id === undefined ||
    raw.id === null;
  const id = typeof raw.id === "string" || typeof raw.id === "number" ? raw.id : null;
  const notification = raw.id === undefined || raw.id === null;
  if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string" || !hasValidId) {
    return { ok: false, id, notification };
  }
  return { ok: true, id, notification };
}

function createRpcHandler(
  deps: StreamableHttpDeps,
  req: HttpRequest,
): RequestHandler {
  const headers = req.headers ?? {};

  // The inner MCP functions are registered HTTP handlers that authenticate
  // themselves, so we forward the caller's headers and let them run the same
  // bearer + origin + content-type guard a direct REST call would.
  const forward = (method: string, body?: unknown): Record<string, unknown> => ({
    headers,
    method,
    body,
    query_params: {},
    path_params: {},
  });

  return async (method, params) => {
    // Every notification is accepted and answered with an empty result; the
    // transport layer then drops the response entirely.
    if (method.startsWith("notifications/")) return {};

    switch (method) {
      case "initialize": {
        return {
          protocolVersion: negotiateProtocolVersion(params["protocolVersion"]),
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: "agentmemory", version: VERSION },
          instructions: MCP_SERVER_INSTRUCTIONS,
        };
      }

      case "ping":
        return {};

      case "tools/list": {
        const res = await triggerMcp(
          deps.sdk,
          "mcp::tools::list",
          forward("GET"),
        );
        if (res.status_code !== 200) return toolErrorResult(res.body);
        const tools = (res.body as { tools?: unknown } | null)?.tools;
        return {
          tools: [
            ...AML_TOOL_DEFS,
            ...(Array.isArray(tools) ? tools : []),
          ],
        };
      }

      case "tools/call": {
        const name = params["name"];
        if (typeof name !== "string" || !name) {
          throw new JsonRpcError(-32602, "name is required");
        }
        const args = objectParams(params["arguments"]);
        const target = amlTarget(name);
        const translated = isAmlAlias(name)
          ? translateAmlArguments(name, args)
          : args;
        const res = await triggerMcp(
          deps.sdk,
          "mcp::tools::call",
          forward("POST", { name: target, arguments: translated }),
        );
        if (res.status_code !== 200) return toolErrorResult(res.body);
        return res.body;
      }

      case "resources/list":
      case "resources/templates/list": {
        const res = await triggerMcp(
          deps.sdk,
          "mcp::resources::list",
          forward("GET"),
        );
        if (res.status_code !== 200) {
          throw new JsonRpcError(-32603, errorMessage(res.body));
        }
        const resources = (res.body as { resources?: unknown } | null)?.resources;
        if (!Array.isArray(resources)) {
          throw new JsonRpcError(
            -32603,
            "Agent Memory returned an invalid resource inventory",
          );
        }
        if (method === "resources/list") {
          return {
            resources: resources.filter(
              (resource) => !resourceUri(resource).includes("{"),
            ),
          };
        }
        return {
          resourceTemplates: resources.filter((resource) =>
            resourceUri(resource).includes("{"),
          ),
        };
      }

      case "resources/read": {
        const uri = params["uri"];
        if (typeof uri !== "string" || !uri) {
          throw new JsonRpcError(-32602, "uri is required");
        }
        const res = await triggerMcp(
          deps.sdk,
          "mcp::resources::read",
          forward("POST", { uri }),
        );
        if (res.status_code !== 200) {
          throw new JsonRpcError(-32603, errorMessage(res.body));
        }
        return res.body;
      }

      case "prompts/list": {
        const res = await triggerMcp(
          deps.sdk,
          "mcp::prompts::list",
          forward("GET"),
        );
        if (res.status_code !== 200) {
          throw new JsonRpcError(-32603, errorMessage(res.body));
        }
        return res.body;
      }

      case "prompts/get": {
        const name = params["name"];
        if (typeof name !== "string" || !name) {
          throw new JsonRpcError(-32602, "name is required");
        }
        const res = await triggerMcp(
          deps.sdk,
          "mcp::prompts::get",
          forward("POST", {
            name,
            arguments: objectParams(params["arguments"]),
          }),
        );
        if (res.status_code !== 200) {
          throw new JsonRpcError(-32603, errorMessage(res.body));
        }
        return res.body;
      }

      default:
        throw new JsonRpcError(-32601, "Method not found");
    }
  };
}

export function createStreamableHttpHandler(deps: StreamableHttpDeps) {
  return async function handleStreamableHttp(
    req: HttpRequest,
  ): Promise<McpResponse> {
    const authErr = checkAuth(req, deps.secret);
    if (authErr) return authErr;

    if (!acceptsJsonResponse(readHeader(req.headers, "accept"))) {
      return {
        status_code: 406,
        body: {
          error:
            "Accept must include application/json or text/event-stream",
        },
      };
    }

    const bodyText = bodyToText(req.body);
    if (!bodyText.trim()) {
      return {
        status_code: 400,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return {
        status_code: 400,
        body: {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        },
      };
    }

    const shape = classifyMessage(parsed);
    if (!shape.ok) {
      return {
        status_code: 400,
        body: {
          jsonrpc: "2.0",
          id: shape.id,
          error: { code: -32600, message: "Invalid Request" },
        },
      };
    }

    const handler = createRpcHandler(deps, req);
    let response: JsonRpcResponse | undefined;
    await processLine(bodyText, handler, (rpc) => {
      response = rpc;
    });

    // A well-formed message without an id is a notification: the spec asks
    // for 202 Accepted and no body.
    if (!response) {
      return { status_code: 202, body: undefined };
    }
    return {
      status_code: 200,
      headers: { "content-type": JSON_CONTENT_TYPE },
      body: response,
    };
  };
}

// GET and DELETE are answered with 405: a stateless server offers no event
// stream to open and has no session to delete.
export function createMethodNotAllowedHandler() {
  return async function handleMethodNotAllowed(): Promise<McpResponse> {
    return {
      status_code: 405,
      headers: { allow: "POST" },
      body: {
        error:
          "This MCP endpoint only accepts POST. It is stateless, so it offers no event stream and no session to delete.",
      },
    };
  };
}
