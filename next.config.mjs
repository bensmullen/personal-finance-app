import constants from "next/constants.js";

const repository = process.env.GITHUB_REPOSITORY?.split("/")[1];
const isPagesBuild =
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.NODE_ENV === "production" &&
  repository;
const basePath = isPagesBuild ? `/${repository}` : "";

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "export",
  trailingSlash: true,
  basePath,
  assetPrefix: basePath || undefined,
  // CI's next dev indicator overlaps the mobile nav; error reporting stays on.
  devIndicators: process.env.CI === "true" ? false : undefined,
  // The E2E demo hostname is a loopback-mapped .localhost secure context.
  // Permit only this CI dev host for assets/HMR; no production/wildcard grant.
  allowedDevOrigins: process.env.CI === "true" ? ["pfm-demo.localhost"] : undefined,
  images: { unoptimized: true },
  typescript: { tsconfigPath: "./tsconfig.next.json" },
};

export default function config(phase) {
  // Resolve the worker's host import before bundling. This selection belongs
  // to the Playwright development server and cannot be supplied at runtime.
  if (phase === constants.PHASE_DEVELOPMENT_SERVER && process.env.PFM_PLAYWRIGHT_SOURCE_HOST === "1") {
    return { ...nextConfig, turbopack: { resolveAlias: {
      "./householdSourceHost.js": "./e2e/support/householdSourceHost.ts",
    } } };
  }
  return nextConfig;
}
