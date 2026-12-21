import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

// The Blood server replaces /__RADIANT_BASE__ with BASE_PATH when serving index.html.
export default defineConfig({
  base: "/__RADIANT_BASE__/",
  plugins: [solid()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // The CSP allows fonts and images from 'self' only, so every asset ships as its own file.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
})
