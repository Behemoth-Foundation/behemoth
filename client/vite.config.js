/**
 * Vite config for the Behemoth GUI.
 *   npm run dev    → http://localhost:5174, /api proxied to the Behemoth API (5055)
 *   npm run build  → dist/ (the Behemoth API serves it in production, SERVE_CLIENT=true)
 * Port 5174 (not Vite's default 5173) so it can run next to a site's own Vite.
 */
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API = process.env.BEHEMOTH_API_URL || 'http://127.0.0.1:5055';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: true,
    proxy: {
      '/api': { target: API, changeOrigin: false },
    },
  },
  build: {
    // The app icons (src/assets/app-icons/*.webp) stay separate files, even the
    // tiny ones — inlined they'd sit in the main bundle for every page load.
    assetsInlineLimit: (file) => (file.endsWith('.webp') ? false : undefined),
    outDir: 'dist',
    sourcemap: false,
  },
});
