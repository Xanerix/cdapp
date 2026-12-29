import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [solid()],
  define: { __CDAPP_MOBILE__: "true" },
  clearScreen: false,
  publicDir: fileURLToPath(new URL("../public/", import.meta.url)),
  server: {
    host: host || false,
    strictPort: true,
    port: 1430,
    fs: {
      allow: [".", "../src", "../public", "../node_modules"],
    },
    hmr: host ? { protocol: "ws", host, port: 1431 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
});
