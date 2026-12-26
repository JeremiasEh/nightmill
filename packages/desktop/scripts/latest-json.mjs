// Writes `latest.json`, which the app's updater reads from the latest release:
// the version, and the signed app for both architectures (one universal build).
// Usage: node latest-json.mjs <tag> <signature file> <out file>
import { readFileSync, writeFileSync } from "node:fs";

const [tag, signatureFile, out] = process.argv.slice(2);
if (!/^v\d+\.\d+\.\d+$/.test(tag ?? "") || !signatureFile || !out) {
  console.error("usage: latest-json.mjs v1.2.3 <signature file> <out file>");
  process.exit(1);
}
const app = {
  signature: readFileSync(signatureFile, "utf8").trim(),
  url: `https://github.com/JeremiasEh/nightmill/releases/download/${tag}/nightmill-macos.app.tar.gz`,
};
const latest = {
  version: tag.slice(1),
  notes: `https://github.com/JeremiasEh/nightmill/releases/tag/${tag}`,
  pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  platforms: { "darwin-aarch64": app, "darwin-x86_64": app },
};
writeFileSync(out, `${JSON.stringify(latest, null, 2)}\n`);
