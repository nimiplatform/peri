import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nimiAppVitePlugin } from "@nimiplatform/app-tools/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const isWebRelease = mode === "web-release";
  const isWebCarrier =
    mode === "web" || isWebRelease || process.env.NIMI_APP_CARRIER === "web";
  const outDir = path.resolve(
    repoRoot,
    isWebCarrier ? "dist-web" : "dist/renderer",
  );
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(repoRoot, "package.json"), "utf8"),
  ) as { version?: string };
  const releaseVersion =
    process.env.NIMI_WEB_VERSION?.trim() || pkg.version?.trim() || "0.0.0";
  const assetsDir = isWebRelease
    ? `_releases/${releaseVersion}/assets`
    : "assets";

  return {
    base: isWebCarrier ? "/" : "./",
    define: {
      "import.meta.env.VITE_NIMI_MODE": JSON.stringify("1"),
    },
    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
        ...(isWebRelease ? { release: true } : {}),
        ...(isWebCarrier ? { env: { NIMI_APP_CARRIER: "web" } } : {}),
      }),
      react(),
    ],
    server: {
      host: "127.0.0.1",
      port: 4411,
      strictPort: true,
    },
    build: {
      outDir,
      assetsDir,
      emptyOutDir: true,
      minify: "esbuild",
    },
  };
});
