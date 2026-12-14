// Usage: bun bench/report.ts /path/to/results.jsonl [more results.jsonl files]
interface Sample {
  task: string;
  arm: string;
  repeat: number;
  model: string;
  effort: string;
  valid: boolean;
  timedOut: boolean;
  wallMs: number;
  grade: { pass: boolean };
  usage?: { input_tokens: number; cached_input_tokens: number; cache_write_input_tokens?: number; output_tokens: number };
  mcpCalls: unknown[];
  handoffs: number;
  jev: { input_tokens: number; cost_usd: number; vision_input_tokens: number; retries: number }[];
}

// OpenAI standard short-context list rates per million tokens:
// https://developers.openai.com/api/docs/models/gpt-6.2-astra (gpt-6.3-astra: same rates)
// No estimate when a run's aggregate input exceeds the long-context threshold:
// Codex's aggregate usage can't tell which individual requests exceeded it.
function estimate(s: Sample) {
  const u = s.usage;
  if (!["gpt-6.2-astra", "gpt-6.3-astra"].includes(s.model) || !u || u.input_tokens > 272_000 || s.jev.some((j) => j.vision_input_tokens > 0)) return undefined;
  const written = u.cache_write_input_tokens ?? 0;
  const cache = u.cached_input_tokens;
  const uncached = u.input_tokens - cache - written;
  if (uncached < 0) return undefined;
  return (uncached * 8 + cache * 0.4 + written * 10 + u.output_tokens * 40) / 1e6 + sum(s.jev, (j) => j.cost_usd);
}
const sum = <T>(xs: readonly T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);
const pass = (r: Sample) => r.grade.pass && !r.timedOut;
const secs = (ms: number) => (ms / 1000).toFixed(2);
function time(xs: Sample[]) {
  if (!xs.length) return "—";
  const a = xs.map((x) => x.wallMs).sort((x, y) => x - y);
  const med = (a[Math.floor((a.length - 1) / 2)]! + a[Math.floor(a.length / 2)]!) / 2;
  const p90 = a[Math.ceil(a.length * 0.9) - 1]!;
  return `${secs(med)} / ${secs(p90)}`;
}

const groups = new Map<string, Sample[]>();
const seen = new Set<string>();
const paths = process.argv.slice(2);
if (!paths.length) throw new Error("pass at least one results.jsonl path");
for (const path of paths) {
  for (const line of (await Bun.file(path).text()).split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Sample;
    const key = [row.model, row.effort, row.task, row.arm].join(" · ");
    if (row.valid) {
      const id = `${key} #${row.repeat}`;
      if (seen.has(id)) throw new Error(`duplicate valid sample: ${id}`);
      seen.add(id);
    }
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
}

console.log("| Model · effort · task · arm | Pass / valid | Invalid | All median / p90 (s) | Pass median / p90 (s) | MCP calls | Handoffs / retries | Codex input (cached) / output tokens | Jev input tokens | Mean API estimate | Raw valid times (s; * = fail) |");
console.log("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");
for (const [key, rows] of groups) {
  const valid = rows.filter((r) => r.valid).sort((a, b) => a.repeat - b.repeat);
  const successful = valid.filter(pass);
  const costs = valid.map(estimate);
  const usd = costs.length && costs.every((x) => x !== undefined) ? `$${(sum(costs, (x) => x!) / costs.length).toFixed(4)}` : "—";
  const tokens = valid.length && valid.every((x) => x.usage) ? `${sum(valid, (r) => r.usage!.input_tokens)} (${sum(valid, (r) => r.usage!.cached_input_tokens)}) / ${sum(valid, (r) => r.usage!.output_tokens)}` : "—";
  const raw = valid.map((r) => `${secs(r.wallMs)}${pass(r) ? "" : "*"}`).join(", ") || "—";
  console.log(`| ${key} | ${successful.length}/${valid.length} | ${rows.length - valid.length} | ${time(valid)} | ${time(successful)} | ${sum(valid, (r) => r.mcpCalls.length)} | ${sum(valid, (r) => r.handoffs)} / ${sum(valid, (r) => sum(r.jev, (j) => j.retries))} | ${tokens} | ${sum(valid, (r) => sum(r.jev, (j) => j.input_tokens))} | ${usd} | ${raw} |`);
}
console.log("\nToken counts and call counts are totals over valid samples; prices are estimates, not subscription charges. Unknown vision rates or possible long-context requests are left unpriced. p90 uses nearest rank and is noisy at n=5.");
