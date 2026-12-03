# AGENTS.md — packages/integration-sdk

包名 `@goodjob/integration-connector-sdk`，ESM，TypeScript 编译到 `dist/`。集成连接器的
契约层：清单定义、驱动合规校验与公共导出。被 `integration-worker` 与 `backend` 依赖
（`workspace:*`）。

## 结构

| 路径                                 | 内容                                 |
| ------------------------------------ | ------------------------------------ |
| `src/connector-manifest.ts`          | 连接器清单类型与校验                 |
| `src/connector-driver-compliance.ts` | 驱动合规检查（worker 侧测试依赖）    |
| `src/index.ts`                       | 对外导出入口（`exports` 只暴露 `.`） |
| `src/connector-manifest-test.ts`     | 自测脚本                             |

## 约束

- `main` / `types` / `exports` 都指向 `dist/`，因此 **使用方必须先构建本包**。根
  `pretest` 会先构建它；单独跑 worker 或 backend 的测试前，也要先 `pnpm --filter
@goodjob/integration-connector-sdk run build`。
- `prepare` 脚本会自动 `build`，`pnpm install` 时会执行。
- 这是契约包：改动清单字段或合规规则等于改动所有连接器的行为，必须同步更新
  `integration-worker` 的驱动与相关测试。
- `files: ["dist"]`，不发布源码；新增导出必须同时在 `src/index.ts` 暴露。

## 测试

- `pnpm test` = `pnpm run build && node dist/connector-manifest-test.js`，先构建再跑编译产物。
- 新增用例需在 `test` 脚本里登记（或并入 `connector-manifest-test.ts`）。
