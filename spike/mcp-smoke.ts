// Smoke test: start `jevdrive mcp` over stdio like an agent would, list tools, run one Calculator task.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "bun",
  args: [new URL("../src/cli.ts", import.meta.url).pathname, "mcp"],
  env: { ...process.env } as Record<string, string>,
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log("tools:", tools.map((t) => t.name).join(", "));

const t0 = performance.now();
const res: any = await client.callTool({
  name: "run_task",
  arguments: { goal: "Compute 8 + 9 in Calculator and show the result.", app: "Calculator" },
});
const out = JSON.parse(res.content[0].text);
console.log(`run_task in ${Math.round(performance.now() - t0)}ms:`, JSON.stringify({ status: out.status, reason: out.reason, steps: out.steps_taken, totals: out.totals }));

const st: any = await client.callTool({ name: "status", arguments: { run_id: out.run_id } });
console.log("status:", JSON.parse(st.content[0].text).status);
const bad: any = await client.callTool({ name: "resume", arguments: { run_id: "nope" } });
console.log("bad resume isError:", bad.isError, bad.content[0].text.replace(/\s+/g, " "));
await client.close();
