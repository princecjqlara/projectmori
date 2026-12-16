import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

export default defineConfig([
  ...nextVitals,
  globalIgnores([".local/**", ".vercel/**", "test-results/**", "playwright-report/**", "coverage/**"]),
]);
