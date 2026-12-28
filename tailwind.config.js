/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        nf: {
          bg: "#0B0D12",
          panel: "#141821",
          border: "#1E2533",
          surface: "#1C2230",
          cyan: "#00D4FF",
          violet: "#7C5CFC",
          text: "#F1F5F9",
          muted: "#94A3B8",
          danger: "#EF4444",
          ready: "#10B981",
          warn: "#F59E0B",
        },
      },
      fontFamily: {
        sans: ["Inter", "Segoe UI", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "Cascadia Code", "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
};
