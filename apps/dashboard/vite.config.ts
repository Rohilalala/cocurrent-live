import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Built to dist/ and served by the pilot server (COCURRENT_PILOT_WEB_DIR=<abs>/apps/dashboard/dist),
// whose CSP allows only same-origin scripts, styles and fonts: nothing may be inlined.
export default defineConfig({
  plugins: [react()],
  build: { assetsInlineLimit: 0, modulePreload: { polyfill: false } },
});
