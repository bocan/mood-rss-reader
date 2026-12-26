import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { SERVER_PATHS } from './src/lib/server-paths';

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // A new build activates at once and reloads open tabs, so a deployed fix
      // is live on the next load. (Prompt mode kept a stale SW running until
      // the user clicked through; autoUpdate forces skipWaiting + clientsClaim.)
      registerType: 'autoUpdate',
      strategies: 'generateSW',
      includeAssets: ['favicon.svg'],
      manifest: {
        name: 'Mood Reader',
        short_name: 'Mood Reader',
        description: 'A calm, elegant, self-hosted RSS reader.',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        orientation: 'portrait-primary',
        // The manifest cannot read the oklch tokens in src/index.css, so these
        // are static hex approximations of the light --background / --primary.
        theme_color: '#ffffff',
        background_color: '#ffffff',
        icons: [
          { src: 'icons/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'icons/pwa-maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // Precache the shell AND the self-hosted fonts (woff2 is not in the
        // plugin default) so reading works fully offline.
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // Precache the built shell; any route falls back to index.html offline,
        // except the paths the server answers itself (/api, the public /u/
        // pages, ...), which must always hit the network.
        navigateFallback: '/index.html',
        navigateFallbackDenylist: SERVER_PATHS,
        cleanupOutdatedCaches: true,
        runtimeCaching: [
          {
            // Same-origin API GETs: network first, the cached copy only when the
            // network fails (offline). Not StaleWhileRevalidate: that answered
            // every refetch after a mutation with the previous response, so new
            // folders, mark-read and saved views only showed after a hard reload.
            urlPattern: ({ url, request }) =>
              url.pathname.startsWith('/api/') && request.method === 'GET',
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-cache',
              expiration: { maxEntries: 200, maxAgeSeconds: 7 * 24 * 60 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
      // The SW only runs on a built app; test offline against `vite preview`.
      devOptions: { enabled: false },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    // Proxy API calls to the Fastify server during development so the browser
    // stays same-origin and session cookies work.
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    // Do not publish source maps unless explicitly requested at build time.
    sourcemap: process.env.SOURCE_MAPS === 'true',
  },
});
