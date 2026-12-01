# Embed a Copilot harness agent in a Managed Runtime app

This guide shows how to connect a Microsoft Copilot Studio harness agent to a Microsoft Managed Runtime React app through a Power Platform custom connector.

The browser app does **not** acquire an Entra token with MSAL. The Managed Runtime host owns authentication, connection consent, token injection, policy enforcement, and connector execution.

## Architecture

```text
React chat UI
  -> @microsoft/managed-apps data client
  -> Managed Runtime host
  -> Power Platform custom connector
  -> Copilot Studio agent-as-MCP endpoint
  -> Work IQ, Dataverse, and other agent tools
```

The custom connector exposes one `InvokeServer` operation that transports MCP JSON-RPC over Streamable HTTP.

## What this sample handles

- Managed Runtime connector authentication instead of browser MSAL
- MCP initialization and tool discovery
- Required `Accept: application/json, text/event-stream`
- Required `MCP-Protocol-Version` header
- JSON and Server-Sent Events responses
- Stateless MCP mode with no `Mcp-Session-Id`
- Clean response rendering instead of the raw JSON envelope
- Multi-turn agent context by retaining the agent's `conversationId`
- Deployment with `ms app deploy`

## Prerequisites

1. A Copilot Studio agent that can be invoked through the Copilot harness MCP endpoint.
2. A Power Platform environment with permission to create custom connectors and connections.
3. A Managed Runtime app in the same environment.
4. An Entra app registration configured for delegated OAuth/PKCE.
5. Node.js, Git, and the Managed Apps CLI:

   ```powershell
   npm install --global @microsoft/managed-apps-cli
   ms --version
   ```

## 1. Collect the agent identifiers

Record these values:

| Value | Example placeholder |
|---|---|
| Tenant ID | `REPLACE_WITH_TENANT_ID` |
| Power Platform environment ID | `REPLACE_WITH_ENVIRONMENT_ID` |
| Copilot Studio agent schema name | `REPLACE_WITH_AGENT_SCHEMA_NAME` |
| Entra application client ID | `REPLACE_WITH_ENTRA_CLIENT_ID` |

Do not put client secrets, tokens, connection IDs, or signed URLs in source control.

## 2. Configure the Entra application

Configure the app registration used by the custom connector:

1. Use a single-tenant app registration unless your scenario requires multiple tenants.
2. Add the connector's generated global redirect URI as a Web redirect URI.
3. Configure delegated access for:

   ```text
   https://api.powerplatform.com/copilotstudio-mcp/MCS.InvokeAsMCP
   ```

4. Allow `offline_access` so the Power Platform connection can refresh delegated tokens.
5. Grant tenant consent if your organization requires administrator consent.

Never put a client secret in browser code. This sample uses OAuth authorization code with PKCE.

## 3. Create the custom connector

Copy these templates:

- `connector/apiDefinition.template.json`
- `connector/apiProperties.template.json`

Replace all `REPLACE_WITH_*` values.

The connector endpoint has this shape:

```text
https://api.powerplatform.com/
  copilotstudio-mcp/
  tenants/{tenant-id}/
  environments/{environment-id}/
  agents/{agent-schema-name}
```

The operation must include:

```json
{
  "operationId": "InvokeServer",
  "x-ms-agentic-protocol": "mcp-streamable-1.0"
}
```

The `Accept` header must advertise both MCP response formats:

```text
application/json, text/event-stream
```

Do not add or send `Mcp-Session-Id` when the endpoint runs in stateless mode.

Create or update the connector with Power Platform tooling or the maker portal, then create a delegated user connection for it.

Useful discovery commands:

```powershell
pac auth list
pac connector list
pac connection list
```

## 4. Sign in to the Managed Apps CLI

```powershell
ms auth login
ms auth status
```

Switch to the account that owns the Managed Runtime app and has access to the custom connector.

## 5. Clone or open the Managed Runtime app

For an existing app:

```powershell
ms app clone --app "Your app name" .
```

Or open an existing checkout that contains `ms.config.json`.

Confirm the app:

```powershell
ms app info --json
```

Use the **Managed Apps CLI** for this app. `pac code` and `pa app` target Power Apps Code Apps and do not publish Managed Runtime apps.

## 6. Add the connector as an action data source

List the connector:

```powershell
ms connector list `
  --environment-id "REPLACE_WITH_ENVIRONMENT_ID" `
  --search "Your connector display name"
```

Add it:

```powershell
ms app add data-source `
  --connector "Your connector display name" `
  --connection-id "REPLACE_WITH_CONNECTION_ID" `
  --as action
```

This updates `ms.config.json` and generates:

```text
generated/
  dataSources.ts
  models/
  services/
```

The `.ms/` directory is a local CLI cache. Do not commit it. Connector metadata in that cache can include temporary signed download URLs.

## 7. Patch generated MCP transport metadata

Some connector generators omit the required MCP headers and emit a `void` response hint that causes an SSE response to be parsed as ordinary JSON.

Run:

```powershell
node scripts/patch-mcp-data-source.mjs generated/dataSources.ts
```

Run this again after `ms app refresh data-source`.

The script:

1. Declares `Accept`.
2. Declares `MCP-Protocol-Version`.
3. Removes the generated response hint so `text/event-stream` is returned as raw text for the adapter to decode.

## 8. Add the MCP adapter

Copy:

```text
src/lib/copilot-harness-mcp.ts
```

Set the generated data-source name when constructing the client:

```typescript
const client = new CopilotHarnessMcpClient({
  dataSourceName: "REPLACE_WITH_GENERATED_DATA_SOURCE_NAME",
});
```

Find the name in `generated/dataSources.ts`.

The adapter:

1. Sends `initialize`.
2. Sends `notifications/initialized`.
3. Calls `tools/list`.
4. Selects the agent messaging tool.
5. Calls `tools/call` for each chat message.
6. Unwraps the agent response envelope.
7. Saves `conversationId` and supplies it on the next tool call.

## 9. Connect the adapter to the chat UI

See `src/components/integration-example.tsx`.

The important part is to keep one client instance for the lifetime of the chat:

```tsx
const client = useRef(
  new CopilotHarnessMcpClient({
    dataSourceName: "REPLACE_WITH_GENERATED_DATA_SOURCE_NAME",
  }),
);
```

Then adapt its result to your chat component:

```tsx
send={async (message) => {
  const answer = await client.current.send(message);
  return { message: answer.message };
}}
```

To start a fresh agent conversation:

```typescript
client.current.newConversation();
```

## 10. Build and validate

Use the existing scripts in your Managed Runtime app:

```powershell
npm run typecheck
npm run build
npm run lint
```

Do not introduce a second app configuration such as `power.config.json`. Managed Runtime apps use `ms.config.json`.

## 11. Commit and push

```powershell
git add ms.config.json generated src scripts
git commit -m "Embed Copilot harness chat"
git push
```

Check that no secrets or temporary signed URLs are staged:

```powershell
git grep -n -E "sig=|skoid=|client_secret|access_token"
```

## 12. Deploy with the Managed Apps CLI

Deploy the pushed commit:

```powershell
ms app deploy --commit <commit-sha>
```

If the CLI reports a transient polling timeout, check the existing build before submitting another:

```powershell
ms app build-status --commit <commit-sha> --json
```

When the build succeeds, rerun the deploy command. Confirm the live commit and connector:

```powershell
ms app info --json
```

The output should show:

- The deployed commit
- The custom connector display name
- The generated connector data source

## 13. Test single-turn and multi-turn behavior

Example:

```text
User: Get my last four emails.
Agent: <returns four emails>

User: Which one needs my attention first?
Agent: <answers using the prior turn>
```

The UI should display only the response text. It should not display:

```json
{
  "conversationId": "...",
  "response": [
    "..."
  ]
}
```

The adapter retains that `conversationId` internally.

## Troubleshooting

### The app still opens an MSAL/static-web-app redirect

The live Managed Runtime app is serving an older commit.

```powershell
ms app info --json
ms app deploy --commit <new-commit>
```

Git push updates source; it does not deploy the live Managed Runtime version.

### `Not Acceptable: Client must accept both application/json and text/event-stream`

Declare the `Accept` header in `generated/dataSources.ts` and send:

```text
application/json, text/event-stream
```

Run the included patch script.

### `Mcp-Session-Id header is not supported in stateless mode`

Do not send `Mcp-Session-Id`. Agent conversation continuity is separate from MCP transport sessions; preserve the agent's response `conversationId` in the next tool call instead.

### Raw JSON appears in the chat

The tool returns a JSON string containing:

```json
{
  "conversationId": "...",
  "response": [
    "Rendered answer"
  ]
}
```

Parse the string, render `response`, and retain `conversationId`. The included adapter does this.

### Follow-up questions lose context

Keep one `CopilotHarnessMcpClient` instance for the chat and do not recreate it on every React render. Verify that the tool input schema exposes a property such as `conversationId`; the adapter discovers common variants automatically.

### SSE responses fail with invalid JSON

Remove the generated `responseInfo` for the MCP operation. The Managed Runtime data client then returns the SSE body as text, which the adapter parses event-by-event.

### Connector consent or authorization fails

Verify:

1. The app and connector are in the same environment.
2. The signed-in user has a valid connector connection.
3. The Entra app has the `MCS.InvokeAsMCP` delegated scope.
4. The Copilot Studio agent is shared with the user.
5. Conditional Access and DLP policies permit the connection.

## Security notes

- Never expose connector OAuth tokens to React code.
- Never commit `.ms/`, token caches, signed URLs, connection exports, or browser storage.
- Treat agent responses as untrusted content.
- Let the Managed Runtime host inject authorization.
- Use delegated permissions unless your scenario explicitly requires and supports an application identity.
- Review the custom connector and agent tools before making the repository or app broadly available.

## License

MIT

