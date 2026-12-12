import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { defineConfig } from 'vite';

const virtualId = 'virtual:atmusic-static-manifest';
const resolvedId = `\0${virtualId}`;
function manifestPlugin() {
  return {
    name: 'atmusic-static-manifest',
    resolveId(id: string) {
      return id === virtualId ? resolvedId : null;
    },
    load(id: string) {
      if (id !== resolvedId) return null;
      const root = resolve('web/dist');
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir).sort()) {
          const file = join(dir, name);
          const stat = lstatSync(file);
          if (stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) walk(file);
          else if (stat.isFile()) {
            const path = `/${relative(root, file).split(sep).join('/')}`;
            if (!['/_headers', '/_redirects', '/_worker.js'].includes(path)) files.push(path);
          }
        }
      };
      walk(root);
      if (!files.includes('/index.html')) throw new Error('web/dist has no index.html; build the SPA first');
      const lines = readFileSync(join(root, '_headers'), 'utf8').split(/\r?\n/);
      const rules: { pattern: string; headers: [string, string][] }[] = [];
      for (const line of lines) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        if (!/^\s/.test(line)) rules.push({ pattern: line.trim(), headers: [] });
        else {
          const rule = rules.at(-1);
          const colon = line.indexOf(':');
          if (rule && colon > -1)
            rule.headers.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]);
        }
      }
      return `export const STATIC_FILES = new Set(${JSON.stringify(files)});\nexport const STATIC_HEADER_RULES = ${JSON.stringify(rules)};`;
    },
  };
}

export default defineConfig({
  root: 'web',
  plugins: [manifestPlugin()],
  build: {
    outDir: 'runtime',
    emptyOutDir: true,
    lib: { entry: 'static-entry.ts', formats: ['es'], fileName: () => '_worker.js' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
