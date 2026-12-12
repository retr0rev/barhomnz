/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: '#F8FAFC',
        card: '#FFFFFF',
        border: '#E2E8F0',
        ink: '#0F172A',
        primary: '#4F46E5',
      },
      fontFamily: {
        sans: ['Inter', 'Noto Sans Arabic', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        // One quiet elevation for cards; stronger only for floating surfaces.
        card: '0 1px 2px rgba(15, 23, 42, 0.04), 0 1px 3px rgba(15, 23, 42, 0.06)',
        raised: '0 8px 24px -12px rgba(15, 23, 42, 0.18)',
        pop: '0 24px 56px -28px rgba(15, 23, 42, 0.35)',
        inset: 'inset 0 1px 0 rgba(255, 255, 255, 0.6)',
      },
      transitionTimingFunction: {
        out: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
      keyframes: {
        'fade-rise': {
          from: { opacity: '0', transform: 'translateY(4px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        'dialog-in': {
          from: { opacity: '0', transform: 'translateY(6px) scale(0.985)' },
          to: { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        'fade-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
      },
      animation: {
        'fade-rise': 'fade-rise 180ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'dialog-in': 'dialog-in 200ms cubic-bezier(0.22, 1, 0.36, 1) both',
        'fade-in': 'fade-in 140ms ease-out both',
      },
    },
  },
  plugins: [],
}
