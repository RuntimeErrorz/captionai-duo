#!/usr/bin/env node
/**
 * Fast esbuild Chrome MV3 extension bundler for CaptionAI Duo.
 * - Bundles inject, content, background, and popup TypeScript entries into `dist/`
 * - Copies manifest.json, popup.html, CSS, icons, and _locales into `dist/`
 * - Zero runtime third-party dependencies; supports `--dev` and `--watch`
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

const args = new Set(process.argv.slice(2));
const isDev = args.has("--dev");
const isWatch = args.has("--watch");

const STATIC_COPY_LIST = [
  "manifest.json",
  "popup.html",
  "popup.css",
  "content.css",
  "icons",
  "_locales"
];

const ENTRY_POINTS = {
  inject: path.join(ROOT, "inject/index.ts"),
  content: path.join(ROOT, "content/index.ts"),
  background: path.join(ROOT, "background/index.ts"),
  popup: path.join(ROOT, "popup/index.ts")
};

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing static asset: ${path.relative(ROOT, src)}`);
  }
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function copyStaticAssets() {
  for (const rel of STATIC_COPY_LIST) {
    copyRecursive(path.join(ROOT, rel), path.join(DIST, rel));
  }
}

function dirSizeBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSizeBytes(full) : fs.statSync(full).size;
  }
  return total;
}

const buildOptions = {
  entryPoints: ENTRY_POINTS,
  outdir: DIST,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome112"],
  minify: !isDev,
  sourcemap: isDev ? "inline" : false,
  charset: "utf8",
  legalComments: "none",
  logLevel: "info"
};

function watchStaticAssets() {
  const timers = new Map();
  const scheduleCopy = (rel) => {
    const prev = timers.get(rel);
    if (prev) clearTimeout(prev);
    timers.set(rel, setTimeout(() => {
      timers.delete(rel);
      try {
        copyRecursive(path.join(ROOT, rel), path.join(DIST, rel));
        console.log(`[build] Synced static asset: ${rel}`);
      } catch (err) {
        console.warn(`[build] Failed to sync ${rel}:`, err && err.message ? err.message : err);
      }
    }, 80));
  };
  for (const rel of STATIC_COPY_LIST) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const isDir = fs.statSync(full).isDirectory();
    try {
      fs.watch(full, { recursive: isDir }, () => scheduleCopy(rel));
    } catch (_err) {
      // Fallback for platforms without recursive fs.watch on directories.
      fs.watch(full, () => scheduleCopy(rel));
    }
  }
}

async function main() {
  const t0 = performance.now();
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  copyStaticAssets();

  if (isWatch) {
    const ctx = await esbuild.context(buildOptions);
    await ctx.watch();
    watchStaticAssets();
    console.log(`[build] Watching CaptionAI Duo -> dist/ (${isDev ? "dev" : "prod"})`);
    return;
  }

  await esbuild.build(buildOptions);

  const elapsedMs = Math.round(performance.now() - t0);
  const totalKb = (dirSizeBytes(DIST) / 1024).toFixed(1);
  const sizes = Object.keys(ENTRY_POINTS).map((name) => {
    const file = path.join(DIST, `${name}.js`);
    const kb = (fs.statSync(file).size / 1024).toFixed(1);
    return `  - ${name}.js: ${kb} KB`;
  });
  console.log(`[build] Built dist/ (${isDev ? "dev" : "prod"}) in ${elapsedMs}ms — total ${totalKb} KB`);
  console.log(sizes.join("\n"));
}

main().catch((err) => {
  console.error("[build] Failed:", err);
  process.exit(1);
});
