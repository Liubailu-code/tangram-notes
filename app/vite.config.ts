import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 期望一个固定端口；strictPort 让端口被占用时直接失败，而不是静默换端口
// （否则 Tauri 会连到一个不存在的 devUrl，表现为白屏，极难排查）
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    // /assets/ is reserved for content-addressed note images in the HTTP API.
    assetsDir: "static",
    target: "chrome110",
    sourcemap: true,
  },
});
