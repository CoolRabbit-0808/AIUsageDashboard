import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4387', changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (proxyReq, request) => {
            if (request.headers.origin === 'http://127.0.0.1:5173' || request.headers.origin === 'http://localhost:5173') {
              proxyReq.setHeader('Origin', 'http://127.0.0.1:4387');
            }
          });
        },
      },
    },
  },
  // The license report covers every package bundled into the pages and ships with the desktop app.
  build: { outDir: 'dist', emptyOutDir: true, license: { fileName: 'licenses.md' }, rollupOptions: { input: { dashboard: 'index.html', floating: 'floating.html' }, output: { manualChunks: { charts: ['recharts'] } } } },
});
