import { createApp } from './app.js';
import { migrate, openDatabase } from './db.js';

const db = await openDatabase();
await migrate(db);
const port = Number(process.env.PORT ?? 3000);
const server = createApp(db).listen(port, '127.0.0.1', () => {
  console.log(`MCP endpoint: http://127.0.0.1:${port}/mcp`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
  server.close(() => { void db.close().then(() => process.exit(0)); });
});
