// Calls one tool of a Worker with a static token (local instances only: production has no MCP_TOKEN).
//   RELAY_URL=http://localhost:8787 MCP_TOKEN=test-mcp-token node test/appel-mcp.mjs status '{"project":"x"}'
import { callTool } from "./mcp-client.mjs";
const [name, args = "{}"] = process.argv.slice(2);
console.log(await callTool(process.env.RELAY_URL, process.env.MCP_TOKEN, name, JSON.parse(args)));
