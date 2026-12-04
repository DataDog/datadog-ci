import {defineConfig} from 'vitest/config'

export default defineConfig({
  resolve: {
    conditions: ['development'],
  },
  ssr: {
    resolve: {
      conditions: ['development'],
    },
  },
  test: {
    include: ['packages/**/__tests__/**/*.test.ts'],
    globals: true,
    clearMocks: true,
    setupFiles: ['./vitest.setup.ts'],
    server: {deps: {inline: ['clipanion']}},
  },
})
