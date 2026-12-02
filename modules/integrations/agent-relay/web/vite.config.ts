import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// /api is proxied to the relay web server in dev; the built app is served by it in production.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://127.0.0.1:7810", changeOrigin: false } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
