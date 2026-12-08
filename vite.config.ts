import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

// COUNTERFLOW_SITE_DEPLOYMENT=deploy/devnet/site-deployment.json serves that reviewed configuration at
// /native-deployment.json (dev, preview and build output). Unset, the disabled public default is used.
const siteDeployment = process.env.COUNTERFLOW_SITE_DEPLOYMENT;
const deploymentFile = (): Plugin => ({
  name: "counterflow-site-deployment",
  configureServer(server) { if (siteDeployment) server.middlewares.use("/native-deployment.json", (_, res) => { res.setHeader("content-type", "application/json"); res.setHeader("cache-control", "no-store"); res.end(readFileSync(siteDeployment)); }); },
  configurePreviewServer(server) { if (siteDeployment) server.middlewares.use("/native-deployment.json", (_, res) => { res.setHeader("content-type", "application/json"); res.setHeader("cache-control", "no-store"); res.end(readFileSync(siteDeployment)); }); },
  generateBundle() { if (siteDeployment) this.emitFile({ type: "asset", fileName: "native-deployment.json", source: readFileSync(siteDeployment, "utf8") }); },
});

const programs = process.env.COUNTERFLOW_VAULT_ID || process.env.COUNTERFLOW_HOOK_ID
  ? { vault: process.env.COUNTERFLOW_VAULT_ID, hook: process.env.COUNTERFLOW_HOOK_ID }
  : undefined;

export default defineConfig({
  root: "apps/web",
  plugins: [deploymentFile()],
  define: { __COUNTERFLOW_PROGRAMS__: JSON.stringify(programs ?? null) },
  server: {
    proxy: {
      "/api/native": { target: "http://127.0.0.1:8788", changeOrigin: false },
      "/api/feed": { target: "http://127.0.0.1:8789", changeOrigin: false },
    },
  },
  preview: {
    proxy: {
      "/api/native": { target: "http://127.0.0.1:8788", changeOrigin: false },
      "/api/feed": { target: "http://127.0.0.1:8789", changeOrigin: false },
    },
  },
  build: { outDir: "../../dist", emptyOutDir: true },
});
