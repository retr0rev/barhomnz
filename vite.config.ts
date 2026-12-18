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
