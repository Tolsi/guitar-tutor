import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

/**
 * The version is the major.minor of package.json and the number of commits: 0.1.412. The desktop app's CMake
 * build counts the same way, so the site and the app built from one commit carry one version.
 */
function buildInfo() {
  const base = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version.split(".").slice(0, 2).join(".");
  const git = (cmd: string) => {
    try {
      return execSync(`git ${cmd}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      return "";
    }
  };
  const count = git("rev-list --count HEAD");
  return { version: `${base}.${count || 0}`, commit: git("rev-parse --short HEAD"), date: new Date().toISOString().slice(0, 10) };
}
const info = buildInfo();

export default defineConfig({
  base: process.env.BASE_PATH ?? "/",
  // Audio worklets are loaded as ES modules; the NAM worklet imports the wasm glue code.
  worker: { format: "es" },
  define: {
    __APP_VERSION__: JSON.stringify(info.version),
    __APP_COMMIT__: JSON.stringify(info.commit),
    __BUILD_DATE__: JSON.stringify(info.date),
  },
});
