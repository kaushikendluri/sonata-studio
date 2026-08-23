/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: false, // AudioContext / engine singletons must not be double-mounted
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
