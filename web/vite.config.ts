import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// Dev: `bin/dx npm run dev:web` (DX_PORTS=127.0.0.1:5173:5173); API calls proxy to DRAGONFLY_DEV_API.
const api = process.env.DRAGONFLY_DEV_API ?? 'http://127.0.0.1:8080';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [solid(), tailwindcss()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    modulePreload: { polyfill: false },
    target: 'es2022',
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: { '/api': { target: api, changeOrigin: true } },
  },
});
