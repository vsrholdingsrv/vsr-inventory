import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  define: { 'import.meta.env.VITE_BUILD_COMMIT': JSON.stringify((process.env.RENDER_GIT_COMMIT||process.env.VITE_BUILD_COMMIT||'unknown').slice(0,7)) },
  plugins: [react()],
  server: {
    port: 5173,
    host: true,
  },
  preview: {
    port: 4173,
    host: true,
  },
});
