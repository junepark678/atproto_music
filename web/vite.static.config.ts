import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  configFile: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    lib: { entry: 'static-entry.ts', formats: ['es'], fileName: () => '_worker.js' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
