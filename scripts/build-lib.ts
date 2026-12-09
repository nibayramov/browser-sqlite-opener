import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const outDir = join(root, 'dist-lib');

await rm(outDir, { recursive: true, force: true });

const bundles = [
  {
    entrypoint: join(root, 'src/lib/sqlite/index.ts'),
    target: 'browser' as const,
    external: [] as string[],
  },
  {
    entrypoint: join(root, 'src/lib/sqlite/browser.ts'),
    target: 'browser' as const,
    external: [] as string[],
  },
  {
    entrypoint: join(root, 'src/lib/sqlite/node.ts'),
    target: 'node' as const,
    external: ['node:fs', 'node:fs/promises', 'node:path'],
  },
];

for (const cfg of bundles) {
  const result = await Bun.build({
    entrypoints: [cfg.entrypoint],
    outdir: outDir,
    format: 'esm',
    target: cfg.target,
    minify: false,
    sourcemap: 'external',
    external: cfg.external,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

const tsc = Bun.spawnSync(['bun', 'x', 'tsc', '-p', 'tsconfig.lib.json'], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
});
if (tsc.exitCode !== 0) {
  process.exit(tsc.exitCode);
}

console.log('Built library bundles and TypeScript declarations into dist-lib/');
