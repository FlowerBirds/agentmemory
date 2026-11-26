// AML compatibility aliases.
//
// "AML" here is the de-facto agent-memory tool convention that Mem0, Oracle
// Agent Memory, Zep and friends converged on: a writer named `add_memory` and
// a reader named `search_memory`. Clients written against that contract
// should work against agentmemory without learning its own tool names.
//
// The aliases are thin: they translate arguments and then run the underlying
// agentmemory tool, so deduplication, auditing, TTL and scoping all behave
// exactly as they do for the native surface.

import { normalizeStringList } from "./remember-arguments.js";
import type { McpToolDef } from "./tools-registry.js";

export const AML_ADD_MEMORY = "add_memory";
export const AML_SEARCH_MEMORY = "search_memory";

export const AML_ALIASES: Record<string, string> = {
  [AML_ADD_MEMORY]: "memory_save",
  [AML_SEARCH_MEMORY]: "memory_smart_search",
};

export function isAmlAlias(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(AML_ALIASES, name);
}

export function amlTarget(name: string): string {
  return AML_ALIASES[name] ?? name;
}

const TAGS_DESCRIPTION =
  "Tags / key concepts to attach. An array of strings or a comma-separated string is also accepted.";

export const AML_TOOL_DEFS: McpToolDef[] = [
  {
    name: AML_ADD_MEMORY,
    description:
      "Store a durable fact, decision, or insight in long-term memory. " +
      "AML-compatible alias for memory_save.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The fact, decision, or insight to remember",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: TAGS_DESCRIPTION,
        },
        category: {
          type: "string",
          description:
            "Memory category: pattern, preference, architecture, bug, workflow, or fact",
        },
        type: {
          type: "string",
          description:
            "Memory type: pattern, preference, architecture, bug, workflow, or fact. Takes precedence over category.",
        },
        concepts: {
          type: "string",
          description:
            "Comma-separated key concepts (an array of strings is also accepted). Takes precedence over tags.",
        },
        files: {
          type: "string",
          description:
            "Comma-separated relevant file paths (an array of strings is also accepted)",
        },
        ttlDays: {
          type: "number",
          description:
            "Forget this memory after this many days. Omit to keep it until it is removed.",
        },
        project: {
          type: "string",
          description:
            "Stable canonical project identifier this memory belongs to (e.g. a slug, UUID, or registry key)",
        },
        agentId: {
          type: "string",
          description:
            "Agent identity to scope this memory to. Omit for shared memory.",
        },
      },
      required: ["content"],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: AML_SEARCH_MEMORY,
    description:
      "Search stored memories and observations for relevant context. " +
      "AML-compatible alias for memory_smart_search.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query (keywords, file names, concepts)",
        },
        limit: {
          type: "number",
          description: "Max results to return (default 10)",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description:
            "Tags to bias ranking toward. Concepts are part of the searchable text, " +
            "so tagged memories rank higher.",
        },
        category: {
          type: "string",
          description:
            "Memory category to bias ranking toward (pattern, preference, architecture, bug, workflow, fact)",
        },
        targetLayer: {
          type: "string",
          enum: ["all", "memory", "observation"],
          description:
            "Search all indexed layers (default), durable memories, or raw observations before ranking",
        },
        project: {
          type: "string",
          description: "Filter by project path",
        },
        agentId: {
          type: "string",
          description: "Filter by owning agent; '*' reads across agents",
        },
        sessionId: {
          type: "string",
          description: "Filter by session id",
        },
        source: {
          type: "string",
          description: "Filter by memory source",
        },
        includeLessons: {
          type: "boolean",
          description:
            "Include lesson matches when targetLayer is all (default true)",
        },
      },
      required: ["query"],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

// Only these native arguments ride through the alias untouched. Anything else
// the caller sends is dropped rather than forwarded blindly.
const SAVE_PASSTHROUGH = [
  "files",
  "ttlDays",
  "sourceObservationIds",
  "project",
  "agentId",
] as const;

const SEARCH_PASSTHROUGH = [
  "limit",
  "project",
  "agentId",
  "sessionId",
  "source",
  "targetLayer",
  "includeLessons",
  "expandIds",
] as const;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function translateAddMemory(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  const content = nonEmptyString(args["content"]);
  if (content) out["content"] = content;

  // `concepts` is agentmemory's native tag field; `tags` is the AML spelling.
  const concepts = normalizeStringList(args["concepts"]);
  const tags = normalizeStringList(args["tags"]);
  if (concepts.length > 0) out["concepts"] = concepts;
  else if (tags.length > 0) out["concepts"] = tags;

  // `type` is the native memory category; `category` is the AML spelling.
  const type = nonEmptyString(args["type"]);
  const category = nonEmptyString(args["category"]);
  if (type) out["type"] = type;
  else if (category) out["type"] = category;

  for (const key of SAVE_PASSTHROUGH) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

function translateSearchMemory(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  const query = nonEmptyString(args["query"]) ?? "";
  const tags = normalizeStringList(args["tags"]);
  const category = nonEmptyString(args["category"]);

  // Concepts are written into the searchable text of every indexed memory
  // (see observationEmbedText), so folding tags into the query is a real
  // ranking signal rather than a simulated filter. There is no native
  // category filter at search time, so category is folded in the same way.
  const terms = [...tags, ...(category ? [category] : [])];
  const effectiveQuery = query
    ? terms.length > 0
      ? `${query} ${terms.join(" ")}`
      : query
    : terms.join(" ");
  if (effectiveQuery) out["query"] = effectiveQuery;

  for (const key of SEARCH_PASSTHROUGH) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

export function translateAmlArguments(
  alias: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (alias === AML_ADD_MEMORY) return translateAddMemory(args);
  if (alias === AML_SEARCH_MEMORY) return translateSearchMemory(args);
  return args;
}
