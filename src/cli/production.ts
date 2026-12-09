import { KEY_VAR } from "./envfile.js";
import type { Kind } from "./lang.js";

export function productionKeyGuidance(kind: Kind = "node"): string {
  const settings = kind === "worker"
    ? `the production Worker's secret input (\`wrangler secret put ${KEY_VAR}\`)`
    : kind === "next"
      ? "the host's secret settings (for example, Vercel's production environment variables)"
      : "the host's secret settings";
  return `For an authorized production deploy to the same Zoroval project and ingest endpoint, use the host's configured \`${KEY_VAR}\` if present. ` +
    `Otherwise, transfer the verified key from the local env file through ${settings} without printing or committing it. ` +
    "Create a new key only if the user explicitly requests a separate production key or a different Zoroval project.";
}
