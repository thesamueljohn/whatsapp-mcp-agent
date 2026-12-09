import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", assetsDir: "dash", sourcemap: false },
  server: { proxy: { "/api": "http://localhost:3000", "/media": "http://localhost:3000", "/approve": "http://localhost:3000", "/login": "http://localhost:3000" } },
});
