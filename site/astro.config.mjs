import react from "@astrojs/react";
import { defineConfig } from "astro/config";
import sitemap from "./scripts/sitemap.mjs";
import legacyLessonRoutes from "./src/lib/legacy-lesson-routes.json" with { type: "json" };

export default defineConfig({
  integrations: [react(), sitemap()],
  trailingSlash: "always",
  redirects: legacyLessonRoutes,
  vite: {
    build: {
      // Mermaid loads on demand, and its prebuilt ELK renderer alone is about 1,460 kB.
      chunkSizeWarningLimit: 1500,
      rolldownOptions: {
        onLog(level, log, handler) {
          // React Flow's runtime is already compiled. This directive only affects compilation.
          if (
            level === "warn" &&
            log.code === "MODULE_LEVEL_DIRECTIVE" &&
            log.id?.replaceAll("\\", "/").endsWith("node_modules/react-compiler-runtime/dist/index.js") &&
            log.message.includes('"use no memo"')
          ) return;
          handler(level, log);
        },
      },
    },
  },
});
