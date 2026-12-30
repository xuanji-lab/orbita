import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * 浏览器假后端（src/renderer/src/fake/）：真 renderer + 假 `window.orbita`，在普通浏览器里打开。
 * 与 electron.vite.config.ts 的 renderer 段同一个 root / 别名 / 插件，入口只有 fake.html；
 * Electron 的构建不认识这个入口，生产包里没有假后端。
 *
 *   bun run dev:fake     → http://127.0.0.1:5390/fake.html?scenario=kettu（端口可用 ORBITA_FAKE_PORT 改）
 *   bun run build:fake   → out-fake/（静态文件，任何静态服务器都能开）
 */
function fakePort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 5390;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`ORBITA_FAKE_PORT 不是合法端口（1024–65535）：${raw}`);
  return port;
}

export default defineConfig({
  root: resolve(__dirname, "src/renderer"),
  // 相对路径：out-fake/ 放到任何子路径下都能开
  base: "./",
  resolve: { alias: { "@shared": resolve(__dirname, "src/shared") } },
  plugins: [react()],
  build: {
    outDir: resolve(__dirname, "out-fake"),
    emptyOutDir: true,
    assetsInlineLimit: (file: string) => (file.includes("material-icon-theme") ? false : undefined),
    rollupOptions: { input: { fake: resolve(__dirname, "src/renderer/fake.html") } },
  },
  server: {
    // 同主配置：只绑 IPv4 回环、撞端口当场失败（理由见 electron.vite.config.ts 的 server 注释）
    host: "127.0.0.1",
    port: fakePort(process.env.ORBITA_FAKE_PORT),
    strictPort: true,
    fs: { allow: [resolve(__dirname)] },
  },
});
