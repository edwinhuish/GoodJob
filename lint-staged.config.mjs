// 提交前对暂存文件执行检查与自动修复。
// typecheck 是项目级命令、不接受文件参数，因此写成函数返回固定命令：
// lint-staged 只追加文件参数到字符串任务，函数返回值原样执行，且不依赖 bash（Windows 可用）。
// 走 turbo run typecheck，命中缓存时只重跑受影响的包（turbo 从 git 根目录解析工程）。
export default {
  "*.{js,mjs,cjs,ts,tsx}": [
    "prettier --write",
    "eslint --fix --no-warn-ignored",
    () => "pnpm exec turbo run typecheck",
  ],
  "*.{json,md,yml,yaml,css,html}": ["prettier --write"],
};
