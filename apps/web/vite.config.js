import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  /* history routing (/calendar, /clients/42): assets load from the root, the host serves index.html for unknown paths */
  base: '/',
  resolve: {
    /* the shared schemas are TypeScript source: let Vite compile them with the app instead of the CommonJS build */
    alias: {
      '@salon/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)),
      '@salon/domain': fileURLToPath(new URL('../../packages/domain/src/index.ts', import.meta.url)),
    },
  },
  build: {
    target: 'es2022',
    cssCodeSplit: true,
    chunkSizeWarningLimit: 600,
  },
})
