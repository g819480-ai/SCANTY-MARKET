import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: "#0a0a0a",
        brand: { DEFAULT: "#d90429", dark: "#a80220", soft: "#fdecef" },
        line: "#e8e8ea",
        mute: "#6b6b73",
      },
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "sans-serif"],
      },
      boxShadow: {
        card: "0 1px 2px rgba(10,10,10,.04), 0 8px 24px rgba(10,10,10,.06)",
      },
      keyframes: {
        rise: { "0%": { opacity: "0", transform: "translateY(8px)" }, "100%": { opacity: "1", transform: "none" } },
      },
      animation: { rise: "rise .4s ease-out both" },
    },
  },
  plugins: [],
};
export default config;
