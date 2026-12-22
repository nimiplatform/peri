import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { packHostedWeb } from "@nimiplatform/app-tools/web/release";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const outDir = path.join(repoRoot, "dist-web");

const archiveEnv = process.env.NIMI_WEB_ARCHIVE?.trim() || "";
const archivePath = archiveEnv ? path.resolve(repoRoot, archiveEnv) : "";

const requireFromRoot = createRequire(path.join(repoRoot, "package.json"));

function resolvePackageBin(pkgName, binName) {
  const pkgJsonPath = requireFromRoot.resolve(`${pkgName}/package.json`);
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  const rel =
    typeof pkgJson.bin === "string" ? pkgJson.bin : pkgJson.bin?.[binName];
  if (!rel) {
    throw new Error(
      `Unable to resolve "${binName}" CLI entry from ${pkgName}/package.json.`,
    );
  }
  return path.resolve(path.dirname(pkgJsonPath), rel);
}

const tscEntry = resolvePackageBin("typescript", "tsc");
const viteEntry = resolvePackageBin("vite", "vite");

const tscResult = spawnSync(process.execPath, [tscEntry, "--noEmit"], {
  cwd: repoRoot,
  env: process.env,
  stdio: "inherit",
});

if (tscResult.error) {
  throw tscResult.error;
}
if (tscResult.status !== 0) {
  process.exit(tscResult.status ?? 1);
}

// Defer archive packing until after post-build SPA hygiene cleanup and validation.
const buildEnv = {
  ...process.env,
  NODE_ENV: "production",
  NIMI_APP_CARRIER: "web",
};
delete buildEnv.NIMI_WEB_ARCHIVE;

const buildResult = spawnSync(
  process.execPath,
  [viteEntry, "build", "--mode", "web-release"],
  {
    cwd: repoRoot,
    env: buildEnv,
    stdio: "inherit",
  },
);

if (buildResult.error) {
  throw buildResult.error;
}
if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

// Defense-in-depth cleanup for files incompatible with Hosted Web SPA hosting.
for (const excludedPath of [
  "404.html",
  "service-worker.js",
  "sw.js",
  "registerSW.js",
  "__nimi",
]) {
  const fullPath = path.join(outDir, excludedPath);
  if (existsSync(fullPath)) {
    rmSync(fullPath, { recursive: true, force: true });
  }
}

for (const entry of readdirSync(outDir)) {
  if (/^workbox-.*\.(?:js|mjs)$/iu.test(entry)) {
    rmSync(path.join(outDir, entry), { force: true });
  }
}

const indexHtmlPath = path.join(outDir, "index.html");
const manifestPath = path.join(outDir, "nimi-web-bundle.json");
if (!existsSync(indexHtmlPath)) {
  throw new Error(`Hosted Web release build missing index.html in ${outDir}`);
}
if (!existsSync(manifestPath)) {
  throw new Error(
    `Hosted Web release build missing nimi-web-bundle.json in ${outDir}`,
  );
}

const bundleManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const bundleVersion = bundleManifest.version;
if (typeof bundleVersion !== "string" || !bundleVersion.trim()) {
  throw new Error("nimi-web-bundle.json is missing a valid version.");
}

for (const rel of [
  `_releases/${bundleVersion}/assets`,
  `_releases/${bundleVersion}/app-icon.png`,
]) {
  if (!existsSync(path.join(outDir, rel))) {
    throw new Error(
      `Hosted Web release build missing required runtime asset "${rel}" in ${outDir}`,
    );
  }
}

function assertCleanTree(dir, relative = "") {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const relPath = relative ? `${relative}/${item.name}` : item.name;
    if (/^__nimi(?:\/|$)/iu.test(relPath)) {
      throw new Error(`Forbidden reserved __nimi entry in output: ${relPath}`);
    }
    if (/^_releases\/.*\.html$/iu.test(relPath)) {
      throw new Error(`Forbidden HTML file under _releases/: ${relPath}`);
    }
    if (
      relPath === "404.html" ||
      /(?:^|\/)(?:service-worker|sw|registerSW|workbox-[^/]+)\.(?:js|mjs)$/iu.test(
        relPath,
      )
    ) {
      throw new Error(`Forbidden SPA/SW artifact in output: ${relPath}`);
    }
    if (item.isDirectory()) {
      assertCleanTree(path.join(dir, item.name), relPath);
    }
  }
}

assertCleanTree(outDir);

if (archivePath) {
  mkdirSync(path.dirname(archivePath), { recursive: true });
  if (existsSync(archivePath)) {
    rmSync(archivePath, { force: true });
  }
  await packHostedWeb(outDir, archivePath, { root: repoRoot });
}
