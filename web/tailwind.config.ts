import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#08090c",
          900: "#0c0e13",
          850: "#11141b",
          800: "#161a23",
          750: "#1c212c",
          700: "#232936",
          600: "#2f3746",
          500: "#414b5e",
          400: "#5b6779",
          300: "#8792a3",
          200: "#b6bfcc",
          100: "#dde3ec",
        },
        accent: {
          DEFAULT: "#6ee7c4",
          dim: "#3fae8c",
          deep: "#12463a",
        },
        warn: "#f5b544",
        danger: "#ff6b6b",
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "-apple-system", "Segoe UI", "sans-serif"],
        mono: ["JetBrains Mono", "SFMono-Regular", "Consolas", "monospace"],
      },
      fontSize: {
        "2xs": ["10px", "13px"],
      },
    },
  },
  plugins: [],
};

export default config;
