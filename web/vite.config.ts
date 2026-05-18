import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// ESM equivalent of __dirname (this file lives in <repo>/web).
const here = dirname(fileURLToPath(import.meta.url));
// The single source of truth for env is the repo-root .env, one level up.
const repoRoot = resolve(here, '..');

// Vite config for the dashboard.
// The dev server runs on :5173 and is added to the gateway's CORS allowlist.
export default defineConfig({
  plugins: [react()],
  // Read VITE_* vars from the repo-root .env, not web/.env. Only VITE_-prefixed
  // vars are ever exposed to client code, so backend secrets stay private.
  envDir: repoRoot,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
