import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/* History routing (/b/glow-studio, /manage/A00001): the host serves index.html for unknown paths (infra/Caddyfile.static). */
export default defineConfig({
  plugins: [react()],
  base: '/',
  resolve: {
    /* the shared schemas are TypeScript source: compiled with the app, as in apps/web */
    alias: {
      '@salon/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)),
      '@salon/domain': fileURLToPath(new URL('../../packages/domain/src/index.ts', import.meta.url)),
    },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 600 },
})
