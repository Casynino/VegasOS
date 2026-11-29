import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Native argon2 binding must not be bundled.
  serverExternalPackages: ["@node-rs/argon2"],
  poweredByHeader: false,
  // The version this page was built from: the update banner compares it with the live one.
  env: { NEXT_PUBLIC_BUILD_VERSION: process.env.VERCEL_DEPLOYMENT_ID ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "dev" },
  // Photos uploaded on the live site are kept in Vercel Blob.
  images: { remotePatterns: [{ protocol: "https", hostname: "*.public.blob.vercel-storage.com" }] },
  // Development only: open the dev server from a phone or tablet on the same Wi-Fi (e.g. http://192.168.1.155:3000).
  allowedDevOrigins: ["192.168.*.*", "10.*.*.*", "172.*.*.*", "*.local"], // 172.x: an iPhone hotspot
  // Development only: no "N" badge over the customer pages when testing on a phone.
  devIndicators: false,
  experimental: {
    // Expense receipts (≤ 5 MB) and website photos (≤ 8 MB) are uploaded through server actions.
    serverActions: { bodySizeLimit: "9mb" },
  },
  // The hotel's domain (owner, 2026-10-08): the old Vercel address forwards to it — old links and printed QR codes
  // keep working. /api stays on both, so webhooks (nTZS payments) set up with the old address are never broken.
  async redirects() {
    return [
      // The old in-app portfolio page is gone (owner, 2026-11-30): its address now forwards to the standalone portfolio.
      { source: "/nino", destination: "https://www.casynino.com", permanent: true },
      { source: "/nino/:path*", destination: "https://www.casynino.com", permanent: true },
      {
        source: "/:path((?!api/).*)",
        has: [{ type: "host", value: "vegas-os.vercel.app" }],
        destination: "https://www.vegashoteltz.com/:path",
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
          ...(process.env.NODE_ENV === "production"
            ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" }]
            : []),
        ],
      },
      {
        source: "/staff/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },
};

export default nextConfig;
