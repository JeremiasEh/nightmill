import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The server's content security policy allows no inlined files.
  build: { assetsInlineLimit: 0 },
  // `pnpm dev` shows a running nightmill's data. The host stays the one of the
  // page, because nightmill refuses changes from pages of another host.
  server: { proxy: { "/api": { target: "http://localhost:7080", changeOrigin: false } } },
});
