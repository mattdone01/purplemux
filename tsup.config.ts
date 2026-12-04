import { defineConfig } from 'tsup';

export default defineConfig({
  // agent-local is the local agent side, loaded by agent-side/load-local.ts at run time and never bundled into server
  // (S5d consult ruling (A)).
  entry: { server: 'server.ts', runner: 'runner.ts', 'agent-local': 'src/lib/agent-side/local.ts' },
  format: ['cjs'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  external: ['next', 'react', 'react-dom', 'pino', 'pino-roll', 'pino-pretty', 'better-sqlite3'],
  noExternal: ['web-push', 'jose', 'ws', 'nanoid', 'zod', 'diff', 'smol-toml', 'dayjs'],
  esbuildOptions(options) {
    options.alias = {
      '@': './src',
    };
  },
});
