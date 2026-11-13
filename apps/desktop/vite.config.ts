import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// Tauri's devUrl must match this origin exactly, and strictPort keeps it from
// silently drifting to 1421 (which would then fail the sidecar's CORS allowlist).
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  envPrefix: ["VITE_", "ORRERY_"],
  build: {
    target: "es2022",
    sourcemap: true,
  },
})
