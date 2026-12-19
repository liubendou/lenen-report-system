# 自托管前端第三方库清单（v2.0.0）

全部库文件均为官方预构建单文件，离线自托管于本目录，无需外网 CDN 或运行时 `npm install`。

| 文件 | 库名 | 锁定版本 | 协议 | 用途 | 原始体积 |
|---|---|---|---|---|---:|
| `basecoat-nova.min.css` | Basecoat CSS | `1.4.7` | MIT | 基于 shadcn/ui（Nova 风格）与 Tailwind v4 的纯 CSS 语义组件系统 | ~320 KB（gzip ~34 KB） |
| `anime.esm.min.js` | Anime.js | `5.1.0` | MIT | 页面入场、交错揭示、数字滚动与弹簧反馈动效引擎 | ~128 KB（gzip ~45 KB） |
| `auto-animate.esm.min.js` | @formkit/auto-animate | `0.11.0` | MIT | 列表、抽屉、通知栈零配置 FLIP 微互动 | ~11 KB（gzip ~4 KB） |
| `confetti.esm.mjs` | canvas-confetti | `1.9.4` | ISC | 缴费齐备/导入完成/离校完结等里程碑轻礼花反馈 | ~24 KB（gzip ~7 KB） |

另外，`public/js/icons.js` 内置 Lucide Icons 路径子集（ISC License, lucide.dev），通过纯 `document.createElementNS` 渲染，零 `innerHTML`。
