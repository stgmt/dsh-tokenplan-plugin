import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const failures = [];
const ok = (message) => console.log(`ok   ${message}`);
const fail = (message) => { failures.push(message); console.log(`FAIL ${message}`); };
const read = (path) => readFileSync(join(root, path), "utf8");
const want = (condition, message) => (condition ? ok(message) : fail(message));

const pkg = JSON.parse(read("package.json"));
want(pkg.name === "dsh-tokenplan-plugin", "package name is dsh-tokenplan-plugin");
want(/^\d+\.\d+\.\d+$/.test(pkg.version), "package version is semver");
want(pkg.license === "MIT", "license is MIT");
want(pkg.dsh?.bundle?.patch === "./cordis.patch.yml", "dsh bundle patch is declared");
want(typeof pkg.dsh?.compatibility?.dsh === "string", "dsh compatibility range is declared");
want(Array.isArray(pkg.files) && pkg.files.length > 0, "package files list is not empty");

for (const file of ["cordis.patch.yml", "README.md", "SECURITY.md", "CHANGELOG.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "docs/CONTRACTS.md", "docs/VERIFY.md", "scripts/catalog.test.mjs", "scripts/adapter.test.mjs"]) {
  want(existsSync(join(root, file)), `file exists: ${file}`);
}

const patch = read("cordis.patch.yml");
want(/id:\s*dsh-tokenplan-plugin/u.test(patch), "patch mounts the dsh-tokenplan-plugin plugin");
want(patch.includes("baseURL: https://tokenplan.aipomogator.ru/v1"), "plugin uses the Tokenplan host");
want(patch.includes("apiKeyEnv: TOKENPLAN_API_KEY"), "plugin reads TOKENPLAN_API_KEY");
want(!/^\s*models:/mu.test(patch), "patch carries no model list");
want(!/deepseek-/u.test(patch), "patch carries no model id");
const plugin = read("lib/index.js");
want(/loader\.update\(/u.test(plugin), "plugin writes the discovered catalog into the llm-pi-ai row");
want(!/deepseek-(?!ai\b)[a-z0-9]/u.test(plugin), "plugin code carries no model id");

const httpsLines = patch.split(/\r?\n/u).filter((line) => line.includes("https://"));
want(httpsLines.length === 1, "exactly one https endpoint in the patch");
want(!/http:\/\//u.test(patch), "patch contains no plain http endpoint");
const host = patch.match(/baseURL:\s*(https:\/\/[^\s]+)/u)?.[1];
want(Boolean(host && plugin.includes(`baseURL: '${host}'`)), "default endpoint matches the patch");
want(!/http:\/\//u.test(plugin), "no plain HTTP endpoint in plugin source");

const sourceFiles = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir)) {
    if (["node_modules", ".git", "dist", "docs"].includes(entry)) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) walk(full);
    else if (/\.(?:yml|yaml|json|mjs|js|ts)$/u.test(entry)) sourceFiles.push(full);
  }
};
walk(root);
want(sourceFiles.includes(join(root, "lib", "index.js")), "audit includes shipped plugin code");

const forbidden = [
  [/opencode/iu, "OpenCode reference"],
  [/\bzen\b/iu, "Zen reference"],
  [/x-opencode-/u, "OpenCode header"],
  [/\bBearer\s+[A-Za-z0-9._-]{10,}/u, "literal bearer token"],
  [/\bsk-[A-Za-z0-9_-]{12,}/u, "api-key literal"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/u, "private key"],
];
for (const file of sourceFiles) {
  if (file === fileURLToPath(import.meta.url)) continue;
  const text = readFileSync(file, "utf8");
  for (const [pattern, label] of forbidden) {
    if (pattern.test(text)) fail(`${label} in ${relative(root, file)}`);
  }
}

const changelog = read("CHANGELOG.md");
want(changelog.includes(`## ${pkg.version} `), "changelog has an entry for the current version");

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");




