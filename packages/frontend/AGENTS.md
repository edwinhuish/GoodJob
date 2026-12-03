# AGENTS.md — packages/frontend

包名 `goodjob-crm-frontend`，ESM，React 19 + Vite 6，构建到 `dist/`。CRM 的全部网页界面，
纯前端：不直连数据库，也不直连第三方厂商 API。

## 结构

| 路径                                                                         | 内容                                                      |
| ---------------------------------------------------------------------------- | --------------------------------------------------------- |
| `src/main.tsx` / `App.tsx`                                                   | 应用入口与根路由                                          |
| `src/modules/`                                                               | 业务模块（57 个 `.ts`），每个业务域一个，含视图与状态逻辑 |
| `src/integrations/`                                                          | 集成中心与本地运行器页面                                  |
| `src/prototype-api.ts`                                                       | 后端 API 客户端封装                                       |
| `src/self-test.ts`                                                           | 前端自测入口（`pnpm test` 第一段）                        |
| `src/*-test.ts`                                                              | 与模块同名并列的自测脚本                                  |
| `src/planet.ts`、`customer-map.ts`、`prospect-radar.ts`、`lead-ai-search.ts` | 可视化与线索工具                                          |
| `package.json`                                                               | 产品名与版本号，代码 import 后由 Vite 编译期内联          |
| `tests/*.spec.ts`                                                            | Playwright 端到端用例                                     |
| `vite.config.ts`                                                             | 开发代理配置                                              |
| `playwright.config.ts`                                                       | e2e 配置，自带后端 + 前端 webServer                       |

## 开发代理

`vite.config.ts` 把 `/api`、`/uploads` 默认代理到 **4190（开发档）**，不是 4188（个人档）。
历史上默认指向个人档导致过「页面画得出来、数据全加载失败」。要连别的后端请显式给
`VITE_API_TARGET`，不要改默认值。`/whatsapp-plugin/*` 代理到插件服务 `3100` / `5193`。

## 测试

- `pnpm test`：先跑 `src/self-test.ts`，再跑 `src/integrations/integration-api-test.ts`。
  新增自测脚本要追加到 `package.json` 的 `test` 里。命名约定 `xxx.ts` 配 `xxx-test.ts`。
- `pnpm test:mysql-import`：MySQL dump 导入解析自测。
- `pnpm test:e2e`：Playwright，会自己拉起 `CRM_STORE=memory` 的后端（4288）与前端（5288），
  不需要外部服务。
- `pnpm typecheck` 是 `tsc -b`，与 `build` 的第一步相同。

## 约定

- 构建产物只有 `dist/`，由后端或网关静态托管；不要在 `src` 里写绝对路径的资源引用。
- 新增后端接口时同步改 `prototype-api.ts` 的类型，不要在各模块里各写一份 `fetch`。
- 版本号与产品名只从 `package.json` 读（`productName` / `version`），代码里 `import` 后由
  Vite 编译期内联为常量；打包与部署脚本同样读 `package.json`。
- `modules/` 下是平铺的 57 个文件，新增模块沿用同名文件 + `navigation.ts` 注册的既有做法。
