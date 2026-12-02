// Vite builds the app into dist/ — `bhm pack` packs dist/ + bhm.json.
// base './': the app is served from /bhm-apps/<id>/<version>/, so every URL
// it builds must be relative. No source maps (.map files can't go in a package).
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', sourcemap: false, assetsInlineLimit: 0 },
});
