import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const backend = process.env.QQAGENT_BACKEND ?? 'http://127.0.0.1:3210';

// 🔴 基路径必须钉死在这里，不能只靠命令行 `vite build --base=...`。
//
// 2026-11-12 / 11-13 两次白屏事故的共同根因：某次构建用了别的 base
// （产物里出现 /Users/<user>/.dsh/profiles/.../console/ 这种外机绝对路径），
// 于是装机后 index.html 的 <script src> 404 → 模块不执行 → #root 永远空 = 白屏。
//
// 只靠命令行传参挡不住这件事：任何人直接敲一次 `vite build`、
// 或者某个脚本用了旧参数，就会把坏产物覆盖进 ui-console/，而文件名带 hash、
// 大小看着也正常，肉眼完全看不出来。写在这里之后，`vite build`（不带 --base）
// 出来的也是正确路径，误操作不再能产出白屏包。
//
// 开发服务器（vite dev）仍走 `/`，不受影响 —— 下面只在 build 时生效。
export default defineConfig(({ command }) => ({
  // 只有 build 需要 /console/ 前缀；dev 服务器必须留在 /，
  // 否则 npm run dev 打开 127.0.0.1:5173 会 404（页面在 /console/ 下）。
  base: command === 'build' ? '/console/' : '/',
  plugins: [react()],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  build: {
    rollupOptions: {
      output: {
        // 页面按路由懒加载之后，被多页共享的第三方模块会被 Rollup 切成
        // 一堆几百字节的小碎片（一个图标一个文件）—— 省下的解析时间
        // 全被额外的 HTTP 往返吃回去了。这里把不变的依赖并成大块：
        // 一次请求、长期缓存，业务代码改动不会让它们失效。
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react';
          if (id.includes('node_modules/@radix-ui/')) return 'vendor-radix';
          if (id.includes('node_modules/lucide-react/')) return 'vendor-icons';
          return undefined;
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      ignored: [
        '**/.chrome-profile/**',
        '**/.tmp/**',
        '**/screenshots/**',
        '**/dist/**',
        '**/dist-*/*',
        '**/*.tmpdir/**',
        '**/.*.tmpdir/**',
        '**/*.tmp',
        '**/.*.tmp',
      ],
    },
    proxy: {
      '/api': { target: backend, changeOrigin: false },
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
    proxy: {
      '/api': { target: backend, changeOrigin: false },
    },
  },
}));
