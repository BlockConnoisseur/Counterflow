import { defineConfig } from "vite";

export default defineConfig({
  root: "apps/web",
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
