/** @type {import('tailwindcss').Config} */

// Alpine lift-board palette. "slate", "emerald" and "red" are re-tuned in
// place so every screen shares one granite neutral and one gain/loss pair.
const granite = {
  50: "#F2F4F1",
  100: "#E6EAE6",
  200: "#D5DBD6",
  300: "#BAC3BD",
  400: "#96A19A",
  500: "#66716B",
  600: "#4E5953",
  700: "#39433E",
  800: "#26302B",
  900: "#15201B",
};

module.exports = {
  content: ["./renderer/**/*.{html,js}"],
  theme: {
    extend: {
      colors: {
        slate: granite,
        granite,
        fir: { DEFAULT: "#18392B", 700: "#224D3B", 600: "#2C5E48", 300: "#9DBCAB", 100: "#DCE8E1" },
        signal: { DEFAULT: "#F2C230", dark: "#D9A916", 100: "#FCF1C9", 50: "#FEF9E7" },
        emerald: { 50: "#E7F4EC", 100: "#CDEBD8", 300: "#7FD3A0", 400: "#4CC27E", 500: "#2FB463", 600: "#1A8A4A", 700: "#11753F", 800: "#0C5C31" },
        red: { 50: "#FBECEB", 100: "#F6D4D2", 300: "#F29B95", 400: "#EA6A63", 500: "#E0403A", 600: "#CF2F2B", 700: "#B8262A", 800: "#8F1D21" },
        brand: { DEFAULT: "#18392B", dark: "#0F271D", light: "#DCE8E1" },
      },
      fontFamily: {
        sans: ["Barlow", "system-ui", "sans-serif"],
        display: ["Barlow Semi Condensed", "Barlow", "system-ui", "sans-serif"],
      },
      borderRadius: { plate: "4px" },
    },
  },
  plugins: [],
};
