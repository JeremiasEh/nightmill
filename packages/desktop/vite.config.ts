import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The web interface's components and styles, shared with the app's panel.
  resolve: { alias: { "@web": fileURLToPath(new URL("../web/src", import.meta.url)) } },
  // As Tauri expects it: a fixed port in development, and no other files than the app's.
  server: { port: 1420, strictPort: true },
  clearScreen: false,
  build: { target: "safari15", assetsInlineLimit: 0 },
});
