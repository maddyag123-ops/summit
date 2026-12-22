/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      // Tailwind's slate-500/600 are too dim to read as text on our dark cards
      // (3.7:1 and 2.3:1). These keep the same two-step hierarchy at 5.5:1 or better.
      textColor: { slate: { 500: '#9aa8bc', 600: '#8796ac' } },
      placeholderColor: { slate: { 600: '#8796ac' } },
    },
  },
  plugins: [],
}
