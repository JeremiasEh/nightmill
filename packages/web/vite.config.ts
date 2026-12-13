import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The server's content security policy allows no inlined files.
  build: { assetsInlineLimit: 0 },
  // `pnpm dev` shows a running nightmill's data.
  server: { proxy: { "/api": "http://localhost:7080" } },
});
