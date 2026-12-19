import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    sourcemap: false,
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
