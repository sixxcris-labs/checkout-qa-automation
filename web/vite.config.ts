import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite config for the dashboard.
// The dev server runs on :5173 and is added to the gateway's CORS allowlist.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
