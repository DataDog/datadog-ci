import {readFileSync} from 'node:fs'

import {defineConfig} from 'vitest/config'

// Load e2e/.env.local if it exists (gitignored, for local non-secret overrides like DATADOG_CI_COMMAND)
// Secrets (DD_API_KEY, DATADOG_API_KEY, DATADOG_APP_KEY) must come from the environment -- use dd-auth:
//   dd-auth --domain <your-org-domain> -- yarn e2e:test
try {
  for (const line of readFileSync('e2e/.env.local', 'utf-8').split('\n')) {
    const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*)$/)
    if (match && !process.env[match[1]]) {
      let value = match[2]
      if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
        value = value.slice(1, -1)
      }
      process.env[match[1]] = value
    }
  }
} catch {
  // e2e/.env.local is optional
}

if (process.argv.some((arg) => arg.includes('vitest')) && !process.env.DD_API_KEY && !process.env.DATADOG_API_KEY) {
  console.error(
    'Missing DD_API_KEY / DATADOG_API_KEY. Run e2e tests via: dd-auth --domain <your-org-domain> -- yarn e2e:test'
  )
  process.exit(1)
}

export default defineConfig({
  test: {
    include: ['e2e/**/*.test.ts'],
    globals: true,
    setupFiles: ['./e2e/setup.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
})
