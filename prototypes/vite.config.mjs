import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 1430,
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] },
  },
  preview: { host: "127.0.0.1", port: 1430, strictPort: true },
  build: {
    rollupOptions: {
      input: {
        studio: fileURLToPath(new URL("./index.html", import.meta.url)),
        loreImageGeneration: fileURLToPath(new URL("./lore-image-generation.html", import.meta.url)),
        loreAvatar: fileURLToPath(new URL("./lore-avatar.html", import.meta.url)),
        executionTrace: fileURLToPath(new URL("./execution-trace.html", import.meta.url)),
      },
    },
  },
  css: {
    transformer: "lightningcss",
    lightningcss: { cssModules: { animation: false } },
  },
});
