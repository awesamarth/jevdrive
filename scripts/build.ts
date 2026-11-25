// Build the npm package: plain Node ESM in dist/. Dependencies stay external (npm installs them,
// including Cua Driver's native addon). Run with `bun run build`.
//
// esbuild, not Bun.build: Bun's bundler (1.3.14) emitted two copies of src/driver/cua.ts, i.e. two
// Cua sessions, and the CLI's exit cleanup ended the wrong one, leaking isolated browsers under Node.
import { build } from "esbuild";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
await build({
  entryPoints: ["src/cli.ts", "src/index.ts"],
  outdir: "dist",
  bundle: true,
  splitting: true,
  platform: "node",
  target: "node22",
  format: "esm",
  packages: "external",
  logLevel: "warning",
});
const cli = "dist/cli.js";
const code = (await readFile(cli, "utf8")).replace(/^#!.*\n/, "");
await writeFile(cli, `#!/usr/bin/env node\n${code}`);
await chmod(cli, 0o755);
for (const f of ["cli.js", "index.js"]) {
  const text = await readFile(`dist/${f}`, "utf8");
  if (/\bBun\./.test(text)) throw new Error(`dist/${f} uses Bun APIs`);
}
const tsc = Bun.spawnSync(["bunx", "tsc", "-p", "tsconfig.build.json"], { stdout: "inherit", stderr: "inherit" });
if (tsc.exitCode !== 0) throw new Error("type declarations failed");
console.log("built dist/ (node ESM + types)");
