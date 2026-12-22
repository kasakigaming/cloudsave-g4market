import { defineConfig } from "vite";
import { fileURLToPath, URL } from "node:url";
import prefixer from "postcss-prefix-selector";

// Khi build cho G4Play launcher (`G4_LAUNCHER=1 npm run build`): thay API Tauri
// bằng cầu HTTP (src/g4-bridge.ts) để UI chạy ngoài Tauri, và xuất ra
// `dist-launcher/` để không đè `dist/` của app gốc.
const forLauncher = process.env.G4_LAUNCHER === "1";
const bridge = fileURLToPath(new URL("./src/g4-bridge.ts", import.meta.url));

/// Mỗi file theme chỉ áp dụng dưới đúng `<html data-theme="…">` của nó, nên
/// hai bộ CSS cùng nằm trong bundle mà không đè lên nhau. `:root` / `html` /
/// `body` trong file theme được gắn vào chính phần tử html đó.
function scoped(theme: string, file: RegExp) {
  const prefix = `html[data-theme="${theme}"]`;
  return prefixer({
    prefix,
    includeFiles: [file],
    transform(_prefix: string, selector: string) {
      if (selector === ":root" || selector === "html") return prefix;
      if (selector.startsWith(":root")) return prefix + selector.slice(5);
      if (selector.startsWith("html")) return prefix + selector.slice(4);
      return `${prefix} ${selector}`;
    },
  });
}

export default defineConfig({
  clearScreen: false,
  // Launcher load UI qua file:// nên cần đường dẫn asset tương đối.
  base: forLauncher ? "./" : "/",
  server: {
    port: 1420,
    // Tauri trỏ cứng vào cổng này; nếu bị chiếm thì phải báo lỗi chứ không
    // được lặng lẽ nhảy sang cổng khác.
    strictPort: true,
  },
  envPrefix: ["VITE_", "TAURI_"],
  resolve: forLauncher
    ? {
        alias: {
          "@tauri-apps/api/core": bridge,
          "@tauri-apps/api/event": bridge,
          "@tauri-apps/plugin-opener": bridge,
        },
      }
    : {},
  css: {
    postcss: {
      plugins: [scoped("glass", /themes[\/]glass\.css$/), scoped("flat", /themes[\/]flat\.css$/)],
    },
  },
  build: {
    target: "chrome105",
    minify: process.env.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    outDir: forLauncher ? "dist-launcher" : "dist",
  },
});
