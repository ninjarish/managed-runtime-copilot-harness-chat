import { getClient, type DataClient } from "@microsoft/managed-apps/data";
import dataSources from "../../generated/dataSources";

const MCP_ACCEPT = "application/json, text/event-stream";
const MCP_PROTOCOL_VERSION = "2025-06-18";

type JsonObject = Record<string, unknown>;
type DataSources = Parameters<typeof getClient>[0];

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: string | number;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
};

type McpTool = {
  name: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
};

type QueryRequest = {
  jsonrpc: string;
  id?: string;
  method: string;
  params?: JsonObject;
};

export type CopilotHarnessAnswer = {
  message: string;
  conversationId?: string;
};

export type CopilotHarnessOptions = {
  dataSourceName: string;
  operationName?: string;
  dataSourcesInfo?: DataSources;
};

function isRecord(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizedName(value: string): string {
  return value.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function parseJsonRpcResponse(value: unknown, expectedId: string): JsonRpcResponse {
  if (isRecord(value)) return value;
  if (typeof value !== "string") {
    throw new Error("The connector returned an invalid MCP response.");
  }

  const text = value.trim();
  if (text.startsWith("{")) return JSON.parse(text);

  const messages = text
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n"),
    )
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data))
    .filter(isRecord);

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (String(messages[index].id ?? "") === expectedId) return messages[index];
  }
  throw new Error("The MCP stream ended without a response for this request.");
}

function selectAgentTool(result: unknown): McpTool {
  if (!isRecord(result) || !Array.isArray(result.tools)) {
    throw new Error("The MCP server did not return a tool list.");
  }
  const tools = result.tools.filter(
    (tool): tool is McpTool =>
      isRecord(tool) && typeof tool.name === "string" && tool.name.length > 0,
  );
  const selected =
    tools.find((tool) => /chat|message|prompt|agent|copilot/i.test(tool.name)) ?? tools[0];
  if (!selected) throw new Error("The MCP server does not expose an agent tool.");
  return selected;
}

function buildToolArguments(
  tool: McpTool,
  message: string,
  conversationId?: string,
): JsonObject {
  const propertyNames = Object.keys(tool.inputSchema?.properties ?? {});
  const messageProperty = ["message", "prompt", "query", "input", "text", "question"]
    .map((candidate) =>
      propertyNames.find((property) => normalizedName(property) === candidate),
    )
    .find(Boolean);
  const conversationProperty = propertyNames.find((property) =>
    ["conversationid", "conversation", "threadid"].includes(normalizedName(property)),
  );
  const required = tool.inputSchema?.required ?? [];
  const result: JsonObject = {
    [messageProperty ?? (required.length === 1 ? required[0] : "message")]: message,
  };
  if (conversationId && conversationProperty) {
    result[conversationProperty] = conversationId;
  }
  return result;
}

function unwrapAgentEnvelope(value: unknown): CopilotHarnessAnswer | undefined {
  let payload = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text.startsWith("{")) return text ? { message: text } : undefined;
    try {
      payload = JSON.parse(text);
    } catch {
      return { message: value };
    }
  }
  if (!isRecord(payload)) return undefined;

  const responses = Array.isArray(payload.response)
    ? payload.response
    : Array.isArray(payload.responses)
      ? payload.responses
      : undefined;
  const message =
    responses
      ?.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .join("\n\n") ||
    (typeof payload.lastResponse === "string" ? payload.lastResponse : undefined) ||
    (typeof payload.message === "string" ? payload.message : undefined);

  if (!message) return undefined;
  return {
    message,
    conversationId:
      typeof payload.conversationId === "string" ? payload.conversationId : undefined,
  };
}

function unwrapToolResult(result: unknown): CopilotHarnessAnswer {
  if (!isRecord(result)) {
    return unwrapAgentEnvelope(result) ?? { message: JSON.stringify(result, null, 2) };
  }
  if (result.isError === true) {
    const message = Array.isArray(result.content)
      ? result.content
          .filter(isRecord)
          .map((item) => item.text)
          .filter((text): text is string => typeof text === "string")
          .join("\n")
      : "";
    throw new Error(message || "The agent returned an MCP tool error.");
  }

  const structured = unwrapAgentEnvelope(result.structuredContent);
  if (structured) return structured;

  const answers = Array.isArray(result.content)
    ? result.content
        .filter(isRecord)
        .map((item) => unwrapAgentEnvelope(item.text))
        .filter((answer): answer is CopilotHarnessAnswer => Boolean(answer))
    : [];
  if (answers.length > 0) {
    return {
      message: answers.map((answer) => answer.message).join("\n\n"),
      conversationId: answers.reduce<string | undefined>(
        (current, answer) => answer.conversationId ?? current,
        undefined,
      ),
    };
  }

  return { message: JSON.stringify(result.structuredContent ?? result, null, 2) };
}

export class CopilotHarnessMcpClient {
  private readonly client: DataClient;
  private readonly dataSourceName: string;
  private readonly operationName: string;
  private nextRequestId = 1;
  private tool: McpTool | undefined;
  private conversationId: string | undefined;

  constructor(options: CopilotHarnessOptions) {
    this.client = getClient(options.dataSourcesInfo ?? dataSources);
    this.dataSourceName = options.dataSourceName;
    this.operationName = options.operationName ?? "InvokeServer";
  }

  private async post(request: QueryRequest): Promise<unknown> {
    const response = await this.client.executeAsync<
      {
        Accept: string;
        "MCP-Protocol-Version": string;
        queryRequest: QueryRequest;
      },
      unknown
    >({
      connectorOperation: {
        tableName: this.dataSourceName,
        operationName: this.operationName,
        parameters: {
          Accept: MCP_ACCEPT,
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          queryRequest: request,
        },
      },
    });
    if (!response.success) {
      throw response.error instanceof Error
        ? response.error
        : new Error(response.error?.message || "The connector request failed.");
    }
    return response.data;
  }

  private async invoke(method: string, params?: JsonObject): Promise<unknown> {
    const id = String(this.nextRequestId++);
    const payload = parseJsonRpcResponse(
      await this.post({ jsonrpc: "2.0", id, method, params }),
      id,
    );
    if (payload.error) {
      throw new Error(payload.error.message || `MCP error ${payload.error.code ?? "unknown"}`);
    }
    return payload.result;
  }

  private async initialize(): Promise<McpTool> {
    if (this.tool) return this.tool;
    await this.invoke("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "Managed Runtime app", version: "1.0.0" },
    });
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.tool = selectAgentTool(await this.invoke("tools/list"));
    return this.tool;
  }

  async send(message: string): Promise<CopilotHarnessAnswer> {
    const tool = await this.initialize();
    const result = await this.invoke("tools/call", {
      name: tool.name,
      arguments: buildToolArguments(tool, message, this.conversationId),
    });
    const answer = unwrapToolResult(result);
    this.conversationId = answer.conversationId ?? this.conversationId;
    return answer;
  }

  newConversation(): void {
    this.conversationId = undefined;
  }
}
