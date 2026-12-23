import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: __dirname,
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  // "npm run ui:dev": the API comes from the local server.
  server: { port: 4401, proxy: { '/api': 'http://127.0.0.1:4400' } }
});
