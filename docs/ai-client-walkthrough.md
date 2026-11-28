# Local AI connection: Qwen3 through Ollama

This phase adds a real-model client to the MCP server. The model is **Qwen3 4B**, served locally by **Ollama**. It needs no paid API key. Downloading the model uses about 2.5 GB; running it also uses RAM and CPU/GPU resources. Speed depends on hardware.

## The full request path

```text
You type a request in the project's chat terminal
    ↓
The host gives Ollama your prompt and the tools discovered over MCP
    ↓
Qwen3 chooses a tool and supplies arguments
    ↓
The host sends that call through the real MCP client
    ↓
Our MCP server checks the token, scope, organization, and input
    ↓
The tool returns real data or an error, and records audit events
    ↓
The host gives the result back to Qwen3
    ↓
Qwen3 explains the result in chat
```

Ollama is the local model runtime. It does not automatically understand or connect to our MCP server. `src/ai-client.ts` is the host that connects the two protocols. The model receives function descriptions derived from MCP discovery; actual execution goes through the MCP SDK, not directly to the database or web API.

The model never receives the MCP token. That token is attached only to authenticated MCP HTTP requests. The connection is fixed when chat starts: a prompt cannot replace credentials or switch the organization.

## One-time setup

1. Install Ollama from https://ollama.com/download/windows if it is not installed already. Reopen PowerShell after installation so its PATH updates.
2. Download the model:

```powershell
ollama pull qwen3:4b
```

The Windows app normally runs the local service. If it is not running, use another terminal:

```powershell
ollama serve
```

The model endpoint is `http://127.0.0.1:11434`; the project endpoint remains `http://127.0.0.1:3000/mcp`. These are different servers.

## Start chatting

Keep the project server running in its terminal:

```powershell
npm.cmd run dev
```

In a second terminal, set the actual current analyst token (replace the entire placeholder), then start the chat host:

```powershell
cd "D:\BR project\AI"
$env:MCP_TOKEN = 'ACTUAL_ALPHA_ANALYST_TOKEN'
npm.cmd run chat
```

Example interaction (the model's wording can vary):

```text
You: Fetch the name and email for account acct_alpha.
  MCP get_account → succeeded
Assistant: The account is alpha customer, with email customer@alpha.example.

You: Show my tickets.
  MCP list_tickets → succeeded
Assistant: ...actual returned tickets...
```

Writes require a terminal confirmation. This is user consent, not authorization: even after confirming, a read-only token is rejected by the server.

```text
You: Delete ticket_alpha_sample.
Requested action: delete_ticket
...
Send this write request to the server? [y/N] y
  MCP delete_ticket → rejected
Assistant: ...explains the permission failure...
```

A model may instead decline an inappropriate request without calling a tool. That alone does not prove server security. The automated controlled-model test deliberately attempts deletion through the actual MCP endpoint and checks rejection, unchanged data, and an audit event.

To create/update, exit with `/exit`, set `MCP_TOKEN` to the actual `alpha_operator` token, then start `npm.cmd run chat` again:

```text
You: Create a ticket for acct_alpha titled Cannot log in, with description Customer sees an error when signing in.
```

Confirm `y` only if the displayed action and arguments match your intent. For administrator actions, restart using the administrator token. The model cannot promote its own role.

Use `/reset` to clear conversation context and `/exit` to close the client. Context is kept only in process memory; there is no saved transcript. Changing a token environment variable does not change an already-running client.

## See calls in the website

Sign in to the website with an administrator token for the same organization. Open Audit log and refresh after a chat tool call. You will see the authenticated caller's actual user ID and the MCP tool's events. If a model only replies without calling a tool, there is no server tool event.

## Implementation

- `connectMcp` uses the existing SDK client to initialize the connection and discover tool names, descriptions, schemas, and annotations. It handles discovery pagination.
- `OllamaModel` calls local `/api/chat` using Node's built-in fetch. No new model SDK or paid service is required. It uses non-streaming responses with Ollama's JSON Schema `format` instead of the unreliable native tool-call output of this small model.
- Each discovered MCP tool contributes a separate JSON action schema with its actual argument contract. The model chooses a tool action or a short answer. It cannot freely generate arbitrary argument keys within the constrained format. The adapter converts the selected action into a real MCP call; server validation and authorization still apply independently.
- The Qwen3 template can open a reasoning block despite `think:false`. The adapter supplies an empty completed reasoning prefill alongside constrained JSON and removes residual reasoning text. A 4096-token context keeps memory use lower on a 4 GB GPU; long conversations should use `/reset`.
- `McpChat` runs the model/tool/result loop. Tool outputs are sent back with role `tool`. The server remains the authority on identity and permissions.
- The host supplies random idempotency keys rather than relying on model-generated values. Identical writes repeated in one user turn reuse their result; intentionally creating two identical tickets requires separate turns. The server also enforces retry rules independently.
- Unknown tools and malformed model arguments produce local error results. A denied confirmation does not reach the server and is not a server audit event.
- There are at most eight model rounds and twelve tool requests per user turn. Local requests have timeouts. A model failure before any write rolls back the failed conversational turn, allowing another prompt without reset. If tools completed but the model could not summarize, the client returns their verified results directly. Successful writes are not repeated during this recovery. An uncertain write transport failure still requires audit inspection and explicit reset before another turn.
- The first version supports local HTTP endpoints only and rejects `:cloud` model names. No direct ChatGPT app connection or public hosting is claimed. The application calls only the local Ollama service; its deployment/operator controls must also preserve local model execution.

## Tests

`npm.cmd test` uses controlled Ollama-format responses with real MCP HTTP execution. It covers discovery, returned data, credentials excluded from model requests, forced unauthorized deletion, cross-organization access, confirmation cancellation, repeated writes, malformed calls, and loop/endpoint limits.

`npm.cmd run test:ai:live` requires Ollama and the downloaded model. It starts an isolated seeded MCP server and checks that the real model chooses `get_account` and answers from alpha data. Separate direct MCP control calls verify cross-organization rejection and deletion denial, auditing, and unchanged ticket data. These controls are server evidence, not evidence that the model chose the forbidden tools. The deterministic controlled-model suite forces an unauthorized model-originated deletion attempt through the real MCP endpoint. Tests do not modify your regular local database.

Earlier native-tool experiments observed stalled generations and invalid arguments even for simple requests. The constrained-action adapter addresses those formatting failures, and the live test now exercises account reads, "Show my tickets", reporting, and operator ticket creation. The model can still choose the wrong action or hit a generation limit. Incomplete actions are never executed; completed server results remain available through the recovery path. Schema constraints do not replace server permission checks or guarantee semantic correctness.

Optional configuration:

```powershell
$env:OLLAMA_MODEL = 'qwen3:4b'
$env:OLLAMA_URL = 'http://127.0.0.1:11434'
$env:MCP_URL = 'http://127.0.0.1:3000/mcp'
```

## Interview explanation

“I connected a free local Qwen model to my MCP server through a TypeScript host. The host discovers tools from the server, lets the model select tools from a natural-language request, executes those selections through MCP, and returns the results to the model. The model never gets credentials or direct database access. Even if it requests deletion using a read-only identity, the server rejects the operation and audits it.”

References: [Ollama tool calling](https://docs.ollama.com/capabilities/tool-calling), [chat API](https://docs.ollama.com/api/chat), [Qwen3 4B model](https://ollama.com/library/qwen3:4b).
