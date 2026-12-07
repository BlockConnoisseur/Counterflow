import { defineConfig } from "vite";

const programs = process.env.COUNTERFLOW_VAULT_ID || process.env.COUNTERFLOW_HOOK_ID
  ? { vault: process.env.COUNTERFLOW_VAULT_ID, hook: process.env.COUNTERFLOW_HOOK_ID }
  : undefined;

export default defineConfig({
  root: "apps/web",
  define: { __COUNTERFLOW_PROGRAMS__: JSON.stringify(programs ?? null) },
  server: {
    proxy: {
      "/api/native": { target: "http://127.0.0.1:8788", changeOrigin: false },
    },
  },
  preview: {
    proxy: {
      "/api/native": { target: "http://127.0.0.1:8788", changeOrigin: false },
    },
  },
  build: { outDir: "../../dist", emptyOutDir: true },
});
