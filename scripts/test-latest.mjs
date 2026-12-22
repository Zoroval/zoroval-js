// Runs the wrapOpenAI tests against the newest `openai` on npm, whatever the lockfile says, so a release
// that changes the library's streams shows up here. Needs the network and a build (`npm run test:latest`).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "zoroval-latest-"));
try {
  writeFileSync(join(dir, "package.json"), '{"private":true}');
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "openai@latest"], { cwd: dir, stdio: "inherit" });
  const pkg = join(dir, "node_modules", "openai");
  console.log(`openai ${JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version}`);
  execFileSync(process.execPath, ["--test", fileURLToPath(new URL("../test/openai.test.mjs", import.meta.url))], {
    stdio: "inherit", timeout: 240_000, env: { ...process.env, OPENAI_NEWEST: pathToFileURL(join(pkg, "index.mjs")).href },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
