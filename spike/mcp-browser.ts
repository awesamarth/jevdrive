// Browser handoff over MCP: run_task needs text → resume with `type` → Jev continues.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "bun",
  args: [new URL("../src/cli.ts", import.meta.url).pathname, "mcp"],
  env: { ...process.env } as Record<string, string>,
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);
const tool = async (name: string, args: Record<string, unknown>) => {
  const t = performance.now();
  const res: any = await client.callTool({ name, arguments: args });
  const out = JSON.parse(res.content[0].text);
  console.log(
    `${name} ${Math.round(performance.now() - t)}ms → ${out.status} ${out.reason ?? ""} ${out.error ?? ""}\n  steps: ${(out.steps_taken ?? []).join(" | ")}\n  top: ${JSON.stringify(out.top_candidates?.slice(0, 3))}\n  page: ${out.surface?.title} ${out.surface?.url ?? ""}`,
  );
  return out;
};

const a = await tool("run_task", { goal: "Open the Wikipedia article about Ada Lovelace.", url: "https://www.wikipedia.org" });
if (a.status === "handoff") {
  await tool("resume", { run_id: a.run_id, type: { text: "Ada Lovelace", field: "Search Wikipedia", submit: true } });
}
await client.close();
