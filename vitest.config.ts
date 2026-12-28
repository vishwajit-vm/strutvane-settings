import { defineConfig, mergeConfig } from 'vitest/config'
import { sharedConfig } from './vitest.shared.ts'

// Every suite runs without Docker: SQLite (`node:sqlite`, through the framework's real driver) and
// PGlite (real PostgreSQL in WebAssembly) run in process; the HTTP tests boot a real Application.
export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      // A PGlite test boots a whole PostgreSQL in WebAssembly, and the first one in a file also pays
      // the WASM compile. On a loaded machine that took over 30 s (activity-log's RLS suite timed out
      // at 30 s while other gates shared the CPU), so tests get the same 60 s as hooks: a slow boot is
      // not a failure, a hang still is.
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  }),
)
