import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Local API server started by `npm run local` (or `node server/dist/main.mjs`).
// Dev and preview are static-only UIs, so forward `/api` to it. Keep the Host
// header unchanged (no `changeOrigin`): the server's CSRF guard compares the
// browser's Origin with the request URL's origin, which it derives from Host.
const API_PROXY = {
  '/api': {
    target: 'http://127.0.0.1:8787',
    changeOrigin: false,
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    proxy: API_PROXY,
  },
  preview: {
    proxy: API_PROXY,
  },
  test: {
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.ts'],
    // Heavy SQLite migration tests (0013 -> 0017 legacy seeds) comfortably
    // exceed even 30s on slower CI runners; give every test enough headroom.
    testTimeout: 120000,
    hookTimeout: 120000,
    // `node:sqlite` is a Node builtin the local D1 shim imports; it must
    // stay a runtime require, not be bundled by Vite's dep scanner.
    server: {
      deps: {
        external: [/^node:/, 'node:sqlite'],
      },
    },
  },
  // Same builtin, seen by the SSR/rollup resolvers.
  ssr: {
    external: ['node:sqlite'],
  },
  optimizeDeps: {
    exclude: ['node:sqlite'],
  },
})
