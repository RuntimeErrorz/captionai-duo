"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  SHARED_FILES,
  MAIN_SHARED_FILES,
  MAIN_FILES,
  CONTENT_FILES,
  BACKGROUND_FILES,
  POPUP_FILES,
  RUNTIME_FILES,
  loadShared
} = require("../tests/helpers");

const root = path.resolve(__dirname, "..");
const MAX_RUNTIME_LINES = 900;
const guardrailFiles = [
  "AGENTS.md",
  "content/AGENTS.md",
  "background/AGENTS.md",
  "popup/AGENTS.md",
  "tests/AGENTS.md",
  "docs/VERIFIED_DEVELOPMENT.md",
  "docs/VIBE_CODING_WITH_CODEX.md",
  ".github/workflows/verify.yml",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/copilot-instructions.md",
  ".github/ISSUE_TEMPLATE/bug_report.yml"
];

// Verify every declared TypeScript runtime module exists and stays <= 900 lines.
const declaredSet = new Set(RUNTIME_FILES);
for (const file of RUNTIME_FILES) {
  const absolute = path.join(root, file);
  assert.equal(fs.existsSync(absolute), true, `missing runtime module: ${file}`);
  const lines = fs.readFileSync(absolute, "utf8").split(/\r?\n/).length;
  assert.ok(lines <= MAX_RUNTIME_LINES,
    `${file} has ${lines} lines; split it before exceeding ${MAX_RUNTIME_LINES}`);
}

// Verify every .ts file under runtime directories is declared in tests/helpers.js
// and no retired classic-script .js runtime files linger on disk.
const RUNTIME_DIRS = ["shared", "inject", "content", "background", "popup"];
for (const dir of RUNTIME_DIRS) {
  const fullDir = path.join(root, dir);
  for (const name of fs.readdirSync(fullDir)) {
    const rel = `${dir}/${name}`;
    if (name.endsWith(".ts")) {
      assert.equal(declaredSet.has(rel), true,
        `undeclared TypeScript runtime module: ${rel} (add it to tests/helpers.js)`);
    }
    assert.equal(name.endsWith(".js"), false,
      `retired classic-script file must not exist: ${rel}`);
  }
}
for (const retired of ["shared.js", "inject.js", "content.js", "background.js", "popup.js"]) {
  assert.equal(fs.existsSync(path.join(root, retired)), false,
    `retired root runtime script must not exist: ${retired}`);
}

for (const file of guardrailFiles) {
  assert.equal(fs.existsSync(path.join(root, file)), true,
    `missing agentic-development guardrail: ${file}`);
}

const rootInstructions = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
assert.match(rootInstructions, /npm run check/);
assert.match(rootInstructions, /phrase-specific/);
const vibeCodingGuide = fs.readFileSync(
  path.join(root, "docs/VIBE_CODING_WITH_CODEX.md"), "utf8"
);
assert.match(vibeCodingGuide, /Vibe Coding/);
assert.match(vibeCodingGuide, /\/plan/);
assert.match(vibeCodingGuide, /\/review/);
assert.match(vibeCodingGuide, /npm run check/);
assert.match(vibeCodingGuide, /https:\/\/learn\.chatgpt\.com\/docs\/reference\/commands/);
const verifyWorkflow = fs.readFileSync(
  path.join(root, ".github/workflows/verify.yml"), "utf8"
);
assert.match(verifyWorkflow, /permissions:\s*\n\s*contents: read/);
assert.match(verifyWorkflow, /os: \[ubuntu-latest, windows-latest\]/);
assert.match(verifyWorkflow, /npm ci/);
assert.match(verifyWorkflow, /npm run check/);
const pullRequestTemplate = fs.readFileSync(
  path.join(root, ".github/PULL_REQUEST_TEMPLATE.md"), "utf8"
);
assert.match(pullRequestTemplate, /Root cause and invariant/);
assert.match(pullRequestTemplate, /Verification evidence/);

// Manifest, package metadata, locales, and JS syntax checks on tooling scripts.
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
assert.equal(manifest.version, pkg.version, "manifest.json and package.json versions must match");
assert.deepEqual(Object.keys(pkg.dependencies || {}), [],
  "runtime dependencies must stay empty; bundle only devDependencies");
const enLocale = JSON.parse(fs.readFileSync(path.join(root, "_locales/en/messages.json"), "utf8"));
const zhLocale = JSON.parse(fs.readFileSync(path.join(root, "_locales/zh_CN/messages.json"), "utf8"));
assert.deepEqual(Object.keys(zhLocale).sort(), Object.keys(enLocale).sort(),
  "_locales/en and _locales/zh_CN must define identical keys");
const extractPlaceholders = (msg) =>
  Array.from(new Set(String(msg || "").match(/\$\d+/g) || [])).sort();
for (const key of Object.keys(enLocale)) {
  const enPh = extractPlaceholders(enLocale[key] && enLocale[key].message);
  const zhPh = extractPlaceholders(zhLocale[key] && zhLocale[key].message);
  assert.deepEqual(zhPh, enPh,
    `locale placeholder mismatch for "${key}": en=${JSON.stringify(enPh)} zh_CN=${JSON.stringify(zhPh)}`);
}

for (const dir of ["scripts", "scripts/lib", "tests/sim"]) {
  const fullDir = path.join(root, dir);
  if (!fs.existsSync(fullDir)) continue;
  for (const name of fs.readdirSync(fullDir)) {
    if (name.endsWith(".js") || name.endsWith(".mjs")) {
      execFileSync(process.execPath, ["--check", path.join(fullDir, name)], { stdio: "pipe" });
    }
  }
}

// Single-bundle entry contracts for MV3 manifest and popup.html.
assert.deepEqual(manifest.content_scripts[0].js, ["inject.js"]);
assert.equal(manifest.content_scripts[0].world, "MAIN");
assert.deepEqual(manifest.content_scripts[1].js, ["content.js"]);
assert.equal(manifest.background.service_worker, "background.js");

const popup = fs.readFileSync(path.join(root, "popup.html"), "utf8");
const popupScripts = Array.from(popup.matchAll(/<script src="([^"]+)"><\/script>/g),
  (match) => match[1]);
assert.deepEqual(popupScripts, ["popup.js"]);

// Verify every data-i18n* key referenced in popup.html exists in both locale catalogs.
for (const match of popup.matchAll(/data-i18n(?:-(?:title|aria|placeholder))?="([^"]+)"/g)) {
  const key = match[1];
  assert.equal(Object.prototype.hasOwnProperty.call(enLocale, key), true,
    `popup.html references missing en locale key: ${key}`);
  assert.equal(Object.prototype.hasOwnProperty.call(zhLocale, key), true,
    `popup.html references missing zh_CN locale key: ${key}`);
}

// Verify built dist/ bundles exist, parse cleanly, and never leak MAIN bootstrap globals.
const distDir = path.join(root, "dist");
for (const bundle of ["inject.js", "content.js", "background.js", "popup.js"]) {
  const bundlePath = path.join(distDir, bundle);
  assert.equal(fs.existsSync(bundlePath), true,
    `missing built bundle dist/${bundle} (run npm run build)`);
  execFileSync(process.execPath, ["--check", bundlePath], { stdio: "pipe" });
}
for (const asset of [
  "manifest.json",
  "popup.html",
  "popup.css",
  "content.css",
  "_locales/en/messages.json",
  "_locales/zh_CN/messages.json",
  "icons"
]) {
  assert.equal(fs.existsSync(path.join(distDir, asset)), true,
    `missing built asset dist/${asset}`);
}
const distInject = fs.readFileSync(path.join(distDir, "inject.js"), "utf8");
for (const retiredGlobal of [
  "__ytdsCaptionTrackCatalog",
  "__ytdsCaptionTrackTransport",
  "__ytdsCaptionTranslationTrack",
  "__ytdsNetworkHooks",
  "__ytdsPlayerSession"
]) {
  assert.equal(distInject.includes(retiredGlobal), false,
    `dist/inject.js must not reference retired MAIN-world global ${retiredGlobal}`);
}

// Full cross-world import matrix:
// - shared/* may import only shared/*
// - inject/* may import only inject/* plus MAIN_SHARED_FILES and shared/types.ts
// - content/*, background/*, popup/* may import only their own world plus shared/*
const allowedMainShared = new Set([...MAIN_SHARED_FILES, "shared/types.ts"]);
const worldAllowedTargets = {
  shared: new Set(["shared"]),
  inject: new Set(["inject", "shared"]),
  content: new Set(["content", "shared"]),
  background: new Set(["background", "shared"]),
  popup: new Set(["popup", "shared"])
};
for (const file of RUNTIME_FILES) {
  const world = file.split("/")[0];
  const allowedWorlds = worldAllowedTargets[world];
  assert.ok(allowedWorlds, `unknown runtime world for ${file}`);
  const source = fs.readFileSync(path.join(root, file), "utf8");
  for (const match of source.matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g)) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
    const targetWorld = resolved.split("/")[0];
    assert.equal(allowedWorlds.has(targetWorld), true,
      `cross-world import forbidden: ${file} imports ${resolved}`);
    if (world === "inject" && targetWorld === "shared") {
      assert.equal(allowedMainShared.has(resolved), true,
        `MAIN-world module ${file} imports ${resolved}, which is not in MAIN_SHARED_FILES`);
    }
  }
}

// Verify frozen public shared API surface.
const shared = loadShared();
assert.equal(Object.isFrozen(shared), true, "shared/index.ts export surface must remain frozen");
assert.equal(Object.keys(shared).some((key) => key.startsWith("__")), false,
  'module-private "__" helpers must not reach the public shared API');
assert.equal(typeof shared.preparePromptContexts, "function");
assert.equal(typeof shared.cueReferenceAtoms, "function");
assert.equal(typeof shared.alignedTranslationsFromJsonText, "function");
assert.equal(typeof shared.semanticDisplayPlan, "function");
assert.equal(typeof shared.aiSseEvents, "function");
assert.equal(typeof shared.sanitizeDiagnosticValue, "function");
assert.equal(typeof shared.aiErrorDescriptor, "function");
assert.equal(typeof shared.aiErrorMessage, "function");

// Keep unused-export sanity on list lengths.
assert.ok(SHARED_FILES.length > 0 && CONTENT_FILES.length > 0 &&
  BACKGROUND_FILES.length > 0 && POPUP_FILES.length > 0);

console.log(`Architecture checks passed: ${RUNTIME_FILES.length} TS modules, 4 dist bundles, max ${MAX_RUNTIME_LINES} lines.`);
