import { useRef } from "react";
import { AgentChat } from "@/components/agent-chat";
import { CopilotHarnessMcpClient } from "@/lib/copilot-harness-mcp";

const DATA_SOURCE_NAME = "REPLACE_WITH_GENERATED_DATA_SOURCE_NAME";

export function CopilotHarnessPanel() {
  const client = useRef(
    new CopilotHarnessMcpClient({
      dataSourceName: DATA_SOURCE_NAME,
    }),
  );

  return (
    <AgentChat
      send={async (message) => {
        const answer = await client.current.send(message);
        return { message: answer.message };
      }}
      emptyTitle="How can the agent help?"
      placeholder="Ask the Copilot Studio agent"
    />
  );
}

