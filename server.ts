import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ViteDevServer } from 'vite';
import { loadServerConfig } from './server/config.ts';
import { createApp } from './server/app.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer(): Promise<void> {
  const config = loadServerConfig(process.env);
  const app = createApp({ config });
  const httpServer = http.createServer(app);

  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const hmrEnabled = process.env.DISABLE_HMR !== 'true';
    let viteInstance: ViteDevServer | null = null;
    const viteReady = Promise.all([
      import('vite'),
      import('@vitejs/plugin-react'),
      import('@tailwindcss/vite'),
    ]).then(([{ createServer: createViteServer }, { default: react }, { default: tailwindcss }]) =>
      createViteServer({
        configFile: false,
        root: __dirname,
        cacheDir: path.join(os.tmpdir(), `vite-cache-nvidia-nim-${process.getuid?.() ?? 'user'}`),
        plugins: [react(), tailwindcss()],
        resolve: {
          alias: {
            '@': __dirname,
          },
        },
        server: {
          middlewareMode: true,
          hmr: hmrEnabled,
          ...(hmrEnabled ? { ws: { server: httpServer } } : {}),
          watch: process.env.DISABLE_HMR === 'true' ? null : {},
        },
        appType: 'spa',
      }).then((vite) => {
        viteInstance = vite;
        return vite;
      })
    );

    viteReady.catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Unknown Vite initialization error';
      console.error(`[server] Vite initialization failed: ${msg}`);
    });

    app.use((req, res, next) => {
      if (viteInstance) {
        viteInstance.middlewares(req, res, next);
        return;
      }
      viteReady
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, '0.0.0.0', () => {
      httpServer.off('error', reject);
      console.log(
        `[server] Listening on http://0.0.0.0:${config.port} (model: ${config.nvidiaModel}, configured: ${config.isConfigured})`
      );
      resolve();
    });
  });
}

startServer().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'Unknown startup error';
  console.error(`[server] Startup failed: ${message}`);
  process.exit(1);
});
