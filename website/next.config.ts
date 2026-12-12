import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMDX } from 'fumadocs-mdx/next';
import type { NextConfig } from 'next';

const packageRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(packageRoot, '..');
const withMDX = createMDX();

const nextConfig: NextConfig = {
  // Resolve the executable relative to the installed package, not a Next chunk.
  serverExternalPackages: ['run'],
  outputFileTracingRoot: repoRoot,
  outputFileTracingIncludes: {
    '/api/run': ['../packages/run/dist/bin/run-linux-*'],
  },
  turbopack: {
    root: repoRoot,
  },
  async redirects() {
    return [
      {
        source: '/docs/foundations',
        destination: '/docs/foundations/overview',
        permanent: true,
      },
    ];
  },
};

export default withMDX(nextConfig);
