import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { connectMcp, McpChat, OllamaModel } from '../src/ai-client.js';

const readline = createInterface({ input: stdin, output: stdout });
let connection: Awaited<ReturnType<typeof connectMcp>> | undefined;
try {
  const model = new OllamaModel(process.env.OLLAMA_MODEL ?? 'qwen3:4b', process.env.OLLAMA_URL);
  connection = await connectMcp(process.env.MCP_TOKEN ?? '', process.env.MCP_URL);
  const chat = new McpChat(connection.client, connection.tools, model, async (name, args) => {
    console.log(`\nRequested action: ${name}\n${JSON.stringify(args, null, 2)}`);
    return (await readline.question('Send this write request to the server? [y/N] ')).trim().toLowerCase() === 'y';
  }, event => console.log(`  MCP ${event.name} → ${event.outcome}`));
  console.log(`\nLocal AI chat · ${model.model}\nDiscovered tools: ${connection.tools.map(tool => tool.name).join(', ')}`);
  console.log('Your MCP token determines permissions. Use /reset for a new conversation or /exit to quit.');
  console.log('Try: Show my tickets.\n');
  for (;;) {
    const prompt = (await readline.question('You: ')).trim();
    if (prompt === '/exit') break;
    if (prompt === '/reset') { chat.reset(); console.log('Conversation cleared.'); continue; }
    if (!prompt) continue;
    try { console.log(`\nAssistant: ${await chat.ask(prompt)}\n`); }
    catch (error) {
      console.error(error instanceof Error ? error.message : 'Chat failed.');
      if (error instanceof Error && /outcome may be unknown|previous turn was interrupted/.test(error.message)) console.log('Inspect the audit log before retrying a write, then use /reset.');
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not start chat.');
  process.exitCode = 1;
} finally { readline.close(); await connection?.client.close(); }
