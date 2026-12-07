import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { mockApi } from './dev/mock-api.ts';

// Built to plain files under /console/: no inline script or style, so the Sentinel serves the page under a
// content-security policy of 'self' alone (packages/service/src/console.ts). The mock API is for `pnpm dev` only.
export default defineConfig(({ command }) => ({
  base: '/console/',
  plugins: [react(), tailwindcss(), ...(command === 'serve' ? [mockApi()] : [])],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { outDir: 'dist', assetsInlineLimit: 0, chunkSizeWarningLimit: 900, modulePreload: { polyfill: false }, sourcemap: false, reportCompressedSize: false },
}));
