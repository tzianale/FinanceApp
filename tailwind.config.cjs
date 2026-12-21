/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./renderer/**/*.{html,js}"],
  theme: {
    extend: {
      colors: {
        brand: { DEFAULT: "#2660A4", dark: "#1d4c84", light: "#EDF7F6" },
      },
    },
  },
  plugins: [],
};
