import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  env: {
    NEXT_PUBLIC_MOCK_API: process.env.MOCK_API === "1" ? "1" : "0",
  },
};

export default nextConfig;
