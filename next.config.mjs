import { fileURLToPath } from "node:url";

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
  // Playwright's development server compiles a separate, synthetic worker host.
  // Production has no dependency on the test registration module.
  ...(process.env.NODE_ENV === "development" && process.env.PFM_PLAYWRIGHT_SOURCE_HOST === "1" ? {
    turbopack: { rules: {
      "ui/forecast/householdSourceHost.ts": {
        loaders: [fileURLToPath(new URL("./e2e/support/household-source-host-loader.cjs", import.meta.url))],
      },
    } },
  } : {}),
  images: { unoptimized: true },
  typescript: { tsconfigPath: "./tsconfig.next.json" },
};

export default nextConfig;
