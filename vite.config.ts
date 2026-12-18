import path from "node:path";
import { fileURLToPath } from "node:url";
import { nimiAppVitePlugin } from "@nimiplatform/app-tools/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const repoRoot = path.dirname(fileURLToPath(import.meta.url));

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const isWebCarrier =
    mode === "web" ||
    mode === "web-release" ||
    process.env.NIMI_APP_CARRIER === "web";
  const outDir = path.resolve(
    repoRoot,
    isWebCarrier ? "dist-web" : "dist/renderer",
  );

  return {
    base: "./",
    define: {
      "import.meta.env.VITE_NIMI_MODE": JSON.stringify("1"),
    },
    plugins: [
      nimiAppVitePlugin({
        root: repoRoot,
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
      emptyOutDir: true,
    },
  };
});
