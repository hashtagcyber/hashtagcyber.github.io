import { defineConfig } from 'astro/config';

// Tailwind 3 runs through PostCSS (postcss.config.mjs); its base styles are
// imported in src/layouts/BaseLayout.astro.
export default defineConfig({
  site: 'https://hashtagcyber.github.io',
  // Keep the HTML-aware whitespace handling used before Astro 7 (the new
  // default collapses whitespace JSX-style).
  compressHTML: true,
  build: {
    format: 'directory',
  },
});
