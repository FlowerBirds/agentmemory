import { afterEach, describe, expect, it, vi } from "vitest";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { InMemoryKV } from "../src/mcp/in-memory-kv.js";
import { AML_TOOL_DEFS } from "../src/mcp/aml-aliases.js";

const SECRET = "mcp-http-token";

type Handler = (request: unknown) => Promise<unknown>;
type McpHttpResponse = {
  status_code: number;
  headers?: Record<string, string>;
  body: unknown;
};
type JsonRpcBody = {
  jsonrpc: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

function setup() {
  const handlers = new Map<string, Handler>();
  const triggers: Array<{
    function_id: string;
    api_path: string;
    http_method: string;
  }> = [];
  const calls: Array<{ function_id: string; payload: Record<string, unknown> }> = [];
  const kv = new InMemoryKV(undefined);
  const sdk = {
    registerFunction: (id: string, handler: Handler) => handlers.set(id, handler),
    registerTrigger: (trigger: {
      type?: string;
      function_id: string;
      config?: { api_path?: string; http_method?: string };
    }) => {
      if (trigger?.type === "http" && trigger.config?.api_path) {
        triggers.push({
          function_id: trigger.function_id,
          api_path: trigger.config.api_path,
          http_method: trigger.config.http_method ?? "GET",
        });
      }
    },
    on: () => {},
    trigger: async ({
      function_id,
      payload,
    }: {
      function_id: string;
      payload: unknown;
    }) => {
      calls.push({ function_id, payload: payload as Record<string, unknown> });
      const handler = handlers.get(function_id);
      if (!handler) throw new Error(`Missing function ${function_id}`);
      return handler(payload);
    },
  };

  registerApiTriggers(sdk as never, kv as never, SECRET);
  registerMcpEndpoints(sdk as never, kv as never, SECRET);

  // The engine functions the MCP tool handlers call are registered by the
  // worker bootstrap rather than by the API surface, so stub them here.
  handlers.set("mem::remember", async () => ({ id: "mem-1" }));
  handlers.set("mem::smart-search", async () => ({ results: [] }));

  return { handlers, triggers, calls, kv };
}

function httpReq(opts: {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
} = {}) {
  const body = opts.body;
  const bodyText =
    typeof body === "string" ? body : JSON.stringify(body ?? "");
  return {
    method: opts.method ?? "POST",
    headers:
      opts.headers ?? {
        authorization: `Bearer ${SECRET}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "content-length": String(Buffer.byteLength(bodyText)),
      },
    body,
    query_params: {},
    path_params: {},
  };
}

async function post(
  handlers: Map<string, Handler>,
  message: unknown,
  opts: { headers?: Record<string, string> } = {},
): Promise<McpHttpResponse> {
  const handler = handlers.get("mcp::http::stream");
  if (!handler) throw new Error("mcp::http::stream was not registered");
  return (await handler(
    httpReq({ body: message, headers: opts.headers }),
  )) as McpHttpResponse;
}

function rpcBody(response: McpHttpResponse): JsonRpcBody {
  return response.body as JsonRpcBody;
}

describe("MCP Streamable HTTP endpoint", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("registers the MCP endpoint on both paths for POST and answers GET/DELETE with 405", () => {
    const { triggers, handlers } = setup();
    const paths = triggers.filter((t) =>
      t.api_path === "/agentmemory/mcp" || t.api_path === "/mcp",
    );
    expect(paths.map((t) => `${t.api_path} ${t.http_method}`).sort()).toEqual([
      "/agentmemory/mcp DELETE",
      "/agentmemory/mcp GET",
      "/agentmemory/mcp POST",
      "/mcp DELETE",
      "/mcp GET",
      "/mcp POST",
    ]);
    expect(handlers.has("mcp::http::stream")).toBe(true);
    expect(handlers.has("mcp::http::method-not-allowed")).toBe(true);
  });

  it("leaves the existing REST-shaped MCP routes in place", () => {
    const { triggers } = setup();
    const rest = triggers
      .filter((t) => t.api_path.startsWith("/agentmemory/mcp/"))
      .map((t) => `${t.api_path} ${t.http_method}`)
      .sort();
    expect(rest).toEqual([
      "/agentmemory/mcp/call POST",
      "/agentmemory/mcp/prompts GET",
      "/agentmemory/mcp/prompts/get POST",
      "/agentmemory/mcp/resources GET",
      "/agentmemory/mcp/resources/read POST",
      "/agentmemory/mcp/tools GET",
    ]);
  });

  it("answers initialize with the negotiated protocol version", async () => {
    const { handlers } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(res.status_code).toBe(200);
    const body = rpcBody(res);
    expect(body.id).toBe(1);
    expect(body.result?.["protocolVersion"]).toBe("2025-06-18");
    expect(body.result?.["capabilities"]).toEqual({
      tools: {},
      resources: {},
      prompts: {},
    });
    expect(body.result?.["serverInfo"]).toMatchObject({ name: "agentmemory" });
  });

  it("falls back to the newest supported version for an unknown one", async () => {
    const { handlers } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(rpcBody(res).result?.["protocolVersion"]).toBe("2025-11-25");
  });

  it("lists the AML aliases ahead of the native tool surface", async () => {
    const { handlers } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = rpcBody(res).result?.["tools"] as Array<{ name: string }>;
    expect(tools.slice(0, 2).map((t) => t.name)).toEqual([
      "add_memory",
      "search_memory",
    ]);

    // The native list is whatever the daemon publishes -- it drops slot tools
    // while slots are off -- so compare against that rather than a fixed count.
    const native = (await handlers.get("mcp::tools::list")!({
      headers: { authorization: `Bearer ${SECRET}` },
      method: "GET",
    })) as { body: { tools: Array<{ name: string }> } };
    expect(tools).toHaveLength(AML_TOOL_DEFS.length + native.body.tools.length);
    expect(tools.slice(2).map((t) => t.name)).toEqual(
      native.body.tools.map((t) => t.name),
    );
    const names = tools.map((t) => t.name);
    expect(names).toContain("memory_save");
    expect(names).toContain("memory_smart_search");
  });

  it("accepts a notification with 202 and no body", async () => {
    const { handlers } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(res.status_code).toBe(202);
    expect(res.body).toBeUndefined();
  });

  it("rejects unparseable and malformed messages with 400", async () => {
    const { handlers } = setup();

    const parseError = await post(handlers, "not json at all");
    expect(parseError.status_code).toBe(400);
    expect(rpcBody(parseError).error?.code).toBe(-32700);

    const invalid = await post(handlers, { jsonrpc: "1.0", id: 7, method: "tools/list" });
    expect(invalid.status_code).toBe(400);
    expect(rpcBody(invalid).error?.code).toBe(-32600);
    expect(rpcBody(invalid).id).toBe(7);
  });

  it("answers an unknown method with a JSON-RPC error", async () => {
    const { handlers } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/nope",
    });
    expect(res.status_code).toBe(200);
    expect(rpcBody(res).error?.code).toBe(-32601);
  });

  it("requires the bearer secret", async () => {
    const { handlers } = setup();
    const res = await post(
      handlers,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        headers: {
          "content-type": "application/json",
          "content-length": "10",
        },
      },
    );
    expect(res.status_code).toBe(401);
  });

  it("rejects an origin outside the allowlist", async () => {
    const { handlers } = setup();
    const res = await post(
      handlers,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        headers: {
          authorization: `Bearer ${SECRET}`,
          "content-type": "application/json",
          "content-length": "10",
          origin: "http://evil.example.com",
        },
      },
    );
    expect(res.status_code).toBe(403);
  });

  it("requires a JSON content type on writes", async () => {
    const { handlers } = setup();
    const res = await post(
      handlers,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        headers: {
          authorization: `Bearer ${SECRET}`,
          "content-length": "10",
        },
      },
    );
    expect(res.status_code).toBe(415);
  });

  it("refuses an Accept header that rules out both response types", async () => {
    const { handlers } = setup();
    const res = await post(
      handlers,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        headers: {
          authorization: `Bearer ${SECRET}`,
          "content-type": "application/json",
          "content-length": "10",
          accept: "text/plain",
        },
      },
    );
    expect(res.status_code).toBe(406);
  });

  it("answers GET and DELETE with 405", async () => {
    const { handlers } = setup();
    const handler = handlers.get("mcp::http::method-not-allowed");
    if (!handler) throw new Error("mcp::http::method-not-allowed was not registered");
    for (const method of ["GET", "DELETE"]) {
      const res = (await handler(
        httpReq({ method, headers: { authorization: `Bearer ${SECRET}` } }),
      )) as McpHttpResponse;
      expect(res.status_code).toBe(405);
      expect(res.headers?.["allow"]).toBe("POST");
    }
  });
});

describe("AML aliases over the HTTP endpoint", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("translates add_memory into memory_save with concepts and type", async () => {
    const { handlers, calls } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "add_memory",
        arguments: {
          content: "agentmemory ships as a Docker image",
          tags: ["docker", "deploy"],
          category: "architecture",
        },
      },
    });
    expect(res.status_code).toBe(200);
    const call = calls.find((c) => c.function_id === "mcp::tools::call");
    const body = call?.payload["body"] as {
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(body.name).toBe("memory_save");
    expect(body.arguments).toEqual({
      content: "agentmemory ships as a Docker image",
      concepts: ["docker", "deploy"],
      type: "architecture",
    });
  });

  it("lets the native argument win over the AML one", async () => {
    const { handlers, calls } = setup();
    await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "add_memory",
        arguments: {
          content: "x",
          tags: ["from-aml"],
          concepts: "from-native",
          category: "from-aml",
          type: "from-native",
        },
      },
    });
    const call = calls.find((c) => c.function_id === "mcp::tools::call");
    const body = call?.payload["body"] as {
      arguments: Record<string, unknown>;
    };
    expect(body.arguments["concepts"]).toEqual(["from-native"]);
    expect(body.arguments["type"]).toBe("from-native");
  });

  it("translates search_memory into memory_smart_search", async () => {
    const { handlers, calls } = setup();
    await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "search_memory",
        arguments: { query: "docker", limit: 5, project: "agentmemory" },
      },
    });
    const call = calls.find((c) => c.function_id === "mcp::tools::call");
    const body = call?.payload["body"] as {
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(body.name).toBe("memory_smart_search");
    expect(body.arguments).toEqual({
      query: "docker",
      limit: 5,
      project: "agentmemory",
    });
  });

  it("folds tags and category into the search query", async () => {
    const { handlers, calls } = setup();
    await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "search_memory",
        arguments: { query: "deploy", tags: ["docker"], category: "pattern" },
      },
    });
    const call = calls.find((c) => c.function_id === "mcp::tools::call");
    const body = call?.payload["body"] as {
      arguments: Record<string, unknown>;
    };
    expect(body.arguments["query"]).toBe("deploy docker pattern");
  });

  it("drops arguments the alias does not define", async () => {
    const { handlers, calls } = setup();
    await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "search_memory",
        arguments: { query: "x", somethingElse: "should not be forwarded" },
      },
    });
    const call = calls.find((c) => c.function_id === "mcp::tools::call");
    const body = call?.payload["body"] as {
      arguments: Record<string, unknown>;
    };
    expect(body.arguments).not.toHaveProperty("somethingElse");
  });

  it("leaves native tool calls untouched", async () => {
    const { handlers, calls } = setup();
    await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_smart_search",
        arguments: { query: "docker", limit: 3 },
      },
    });
    const call = calls.find((c) => c.function_id === "mcp::tools::call");
    const body = call?.payload["body"] as {
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(body.name).toBe("memory_smart_search");
    expect(body.arguments).toEqual({ query: "docker", limit: 3 });
  });

  it("reports a missing content as a tool error", async () => {
    const { handlers } = setup();
    const res = await post(handlers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "add_memory", arguments: { tags: ["x"] } },
    });
    const result = rpcBody(res).result as {
      isError?: boolean;
      content?: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("content is required");
  });
});
