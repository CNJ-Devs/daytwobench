import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import { DEFAULT_STUDIO_PORT } from '../src/core/port';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss(), {
    // Discover hashed local fonts from the build so first paint needs no external font service.
    name: 'preload-local-fonts',
    transformIndexHtml(_html, { bundle }) {
      const fonts = Object.keys(bundle ?? {}).filter(name => /^assets\/geist-.*\.woff2$/.test(name));
      return fonts.sort().map(name => ({
        tag: 'link', attrs: { rel: 'preload', href: '/' + name, as: 'font', type: 'font/woff2', crossorigin: 'anonymous' },
      }));
    },
  }],
  build: {
    // A release must also include lazy chunks that index.html never references directly.
    manifest: true,
    rollupOptions: { output: { manualChunks(id) {
      if (id.includes('/src/i18n/')) return 'languages';
      if (id.includes('node_modules') && /\/(?:react-dom|scheduler|react)\//.test(id)) return 'react';
    } } },
  },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // Keep browser requests same-origin in development, even when the API listens on a separate port.
    proxy: { '/api': process.env.DAYTWOBENCH_API ?? `http://127.0.0.1:${DEFAULT_STUDIO_PORT}` },
  },
});
