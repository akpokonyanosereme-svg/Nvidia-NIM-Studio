import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  cacheDir: path.join(os.tmpdir(), `vitest-cache-nvidia-nim-${process.getuid?.() ?? 'user'}`),
  plugins: [react()],
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    fsModuleCachePath: path.join(
      os.tmpdir(),
      `vitest-fs-cache-nvidia-nim-${process.getuid?.() ?? 'user'}`
    ),
  },
});
