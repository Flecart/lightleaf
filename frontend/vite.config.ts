import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';

const backend = process.env.LIGHTLEAF_BACKEND ?? 'http://127.0.0.1:8080';

/**
 * The Emacs bindings register their keys and commands in calls marked `@__PURE__`, so the bundler would drop
 * them as unused and leave a keymap that does nothing.
 */
const keepEmacsBindings: Plugin = {
  name: 'keep-emacs-bindings',
  transform: (code, id) => (id.includes('@replit/codemirror-emacs') ? { code: code.replaceAll('/*@__PURE__*/', ''), map: null } : null),
};

export default defineConfig({
  plugins: [preact(), keepEmacsBindings],
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        manualChunks: {
          pdfjs: ['pdfjs-dist'],
          codemirror: ['@codemirror/view', '@codemirror/state', '@codemirror/language', '@codemirror/commands'],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': { target: backend, ws: true, changeOrigin: false },
      '/git': { target: backend },
    },
  },
});
