import type { NextConfig } from 'next';

/**
 * One id per deploy, shared by Next and the service worker.
 *
 * The page registers /sw.js?build=<this id>, so each deploy is a new worker
 * script URL: the browser installs the new worker, it waits, and the student is
 * offered the update (components/pwa). The worker also names its caches after
 * it, so a deploy's caches are discarded when its successor activates.
 *
 * The commit SHA when the platform provides one (Vercel sets
 * VERCEL_GIT_COMMIT_SHA, Cloudflare Workers Builds sets WORKERS_CI_COMMIT_SHA);
 * otherwise the build time, which still changes on every build.
 *
 * Stored in process.env on first evaluation: `next build` loads this file more
 * than once (and in child processes, which inherit the environment), and a
 * timestamp recomputed on each load gave the worker URL and Next's own build id
 * different values within one build.
 */
const BUILD_ID = (process.env.UNIPOCKET_BUILD_ID ||=
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ||
  process.env.WORKERS_CI_COMMIT_SHA?.slice(0, 12) ||
  process.env.GIT_COMMIT_SHA?.slice(0, 12) ||
  `t${Date.now().toString(36)}`);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  generateBuildId: async () => BUILD_ID,
  env: {
    NEXT_PUBLIC_BUILD_ID: BUILD_ID,
  },
  devIndicators: false,
  // No "x-powered-by: Next.js" on every response — it only tells a scanner
  // which framework (and roughly which CVEs) to try.
  poweredByHeader: false,
  // Sent on every response the Worker (or `next start`) produces, API
  // included. Static files served by Cloudflare before the Worker get the same
  // headers from public/_headers — keep the two in step. The CSP itself is per
  // request (it carries a nonce), so it lives in proxy.ts.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          // Old browsers that ignore CSP frame-ancestors.
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // Other sites learn the origin at most, never a path such as
          // /news?article=<id>.
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // The site uses none of these; a script that gets in cannot ask.
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
          },
        ],
      },
    ];
  },
  // pwa/ installs independently (its own node_modules + lockfile), exactly like
  // admin/. Without this, Turbopack walks up and infers the repo root — which
  // holds the React Native app's lockfile — as the workspace root.
  turbopack: {
    root: __dirname,
  },
  // `next dev` otherwise writes its own AGENTS.md/CLAUDE.md into pwa/, which
  // would shadow the repo-level CLAUDE.md for anything working in this folder.
  agentRules: false,
};

export default nextConfig;
