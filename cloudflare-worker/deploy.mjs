// Deploy worker.js to Cloudflare via the `cloudflare execute` connector.
// Usage: node deploy.mjs           (uploads the Worker script)
//        node deploy.mjs schedules (sets the */15 cron trigger afterwards)
// The script is uploaded with the DNBLM_KV binding. No secrets are set here:
// TELEGRAM_BOT_TOKEN must be set separately (see CLOUDFLARE.md) because the
// real token value is not available to this deployment script.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNT_ID = "99addb58d0bf7454a4cae557abdb7694";
const KV_ID = "51657e1824f64e9599194605a17055a3";

function cfExecute(code) {
  const args = JSON.stringify({ account_id: ACCOUNT_ID, code, truncate: false });
  const out = execFileSync("/opt/hatch/bin/cloudflare", ["execute", "--arguments-json", args], { encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
  return out;
}

const mode = process.argv[2] || "deploy";
if (mode === "deploy") {
  const source = readFileSync(path.join(ROOT, "worker.js"), "utf-8");
  const code = `async () => {
  const code = ${JSON.stringify(source)};
  const metadata = { main_module: "worker.js", compatibility_date: "2025-06-01", bindings: [{ type: "kv_namespace", name: "DNBLM_KV", namespace_id: "${KV_ID}" }, { type: "ai", name: "AI" }] };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");
  return cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/dnblm-bot\`, body: form });
}`;
  console.log(cfExecute(code).slice(0, 3000));
} else if (mode === "schedules") {
  const code = `async () => cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/dnblm-bot/schedules\`, body: [{ cron: "*/15 * * * *" }] })`;
  console.log(cfExecute(code).slice(0, 2000));
} else if (mode === "verify") {
  const code = `async () => {
    const script = await cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts/dnblm-bot\` });
    const schedules = await cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts/dnblm-bot/schedules\` });
    const sub = await cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts/dnblm-bot/subdomain\` });
    const secrets = await cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/scripts/dnblm-bot/secrets\` });
    return { handlers: script.handlers, compatibility_date: script.compatibility_date, schedules: schedules.result, subdomain: sub.result, secrets: (secrets.result || []).map((s) => s.name) };
  }`;
  console.log(cfExecute(code).slice(0, 3000));
} else {
  console.log("usage: node deploy.mjs [deploy|schedules|verify]");
  process.exit(2);
}
