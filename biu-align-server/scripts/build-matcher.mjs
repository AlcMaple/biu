import { build } from "esbuild";

// 服务部署只复制 dist；将与渲染端共用的评分和渠道适配器打进纯 Node 模块。
await build({
  entryPoints: ["../shared/server-auto-match.ts"],
  outfile: "dist/matcher.js",
  platform: "node",
  format: "esm",
  target: "node22",
  bundle: true,
  tsconfig: "../tsconfig.json",
});
