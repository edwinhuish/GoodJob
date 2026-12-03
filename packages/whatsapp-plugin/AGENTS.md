# AGENTS.md — packages/whatsapp-plugin

包名 `whatsapp-crm-plugin`（Communication 服务）。前后端一体的独立服务：Express 后端 +
React 控制台，既可作为 CRM `WhatsApp` 页面的内嵌子应用，也可独立部署。

## 结构

| 路径                                | 内容                                                                  |
| ----------------------------------- | --------------------------------------------------------------------- |
| `src/server/index.ts`               | 服务入口（`dev:api` / `start`）                                       |
| `src/server/app.ts`                 | Express 应用装配                                                      |
| `src/server/config.ts`              | 环境变量与运行配置解析（生产 fail-closed）                            |
| `src/server/crm-auth.ts`            | 复用 GoodJob CRM 签名会话的身份校验                                   |
| `src/server/db/`                    | 数据访问与迁移（MySQL / 本机 PGlite）                                 |
| `src/server/providers/`             | Baileys 与 Meta 通道 Provider、AI Provider                            |
| `src/server/services/`              | 业务服务：账号、会话、消息、翻译、自动回复、分析、CRM 同步            |
| `src/server/realtime.ts`            | Socket.IO 实时通道                                                    |
| `src/server/outbound-proxy.ts`      | 出站代理（Baileys CONNECT 代理）                                      |
| `src/server/security/encryption.ts` | AES-256-GCM AuthState 与主密钥                                        |
| `src/server/scripts/`               | `db:migrate`、`db:init`、`db:seed-demo`、`db:cleanup-demo` 等运维脚本 |
| `src/web/`                          | React 运维控制台（Vite 构建到 `dist/`）                               |
| `src/shared/types.ts`               | 前后端共享类型                                                        |
| `tests/`                            | Vitest 用例（`vitest run`）                                           |
| `docs/`                             | 包内文档：`ARCHITECTURE.md`、`PRODUCTION_DEPLOYMENT.md`               |
| `skills/`                           | 运行时技能资源，随产物分发，不要当作文档迁移                          |

## 约束

- Node >= 20。生产构建由 `build:web` + `build:server` 组成，Web 产物 `dist/`、服务端产物
  `dist-server/`，同一 Express 进程提供静态前端。
- 生产定位是单租户、单实例、私网部署；不支持 `tenant_id` 多租户、多实例账号租约与
  Socket.IO 多实例 Adapter，不要按多租户假设写代码。
- 生产必须 `DATABASE_CLIENT=mysql`、显式 `SESSION_MASTER_KEY`、`SEED_DEMO=false`、
  `AUTO_MIGRATE=false`；迁移先独立跑 `pnpm run db:migrate` 再启动。
- `.data/`（本机数据库与 `dev-master.key`）与 `.env` 不得提交，主密钥与数据库必须成对备份。
- 加密、AuthState、凭据只走 `src/server/security/encryption.ts`，密钥不得写入日志。
- 许可证为 GPL-3.0-only；上游组件归属见包内 `THIRD_PARTY_NOTICES.md`，与 CRM 的
  `docs/THIRD_PARTY_NOTICES.md` 不同，不要混用。
- 包内文档留在 `packages/whatsapp-plugin/docs/`，不要移到仓库根 `docs/`。

## 命令

- `pnpm run dev`：API（3100）+ Vite 前端并行。
- `pnpm run test`：`vitest run`；`test:release` 额外先 typecheck 与 build。
- `pnpm run db:cleanup-demo` 必须先 dry-run 拿到摘要，再用 `--apply --plan-digest=<摘要>` 执行；
  清理脚本只删演示数据，不修改 Schema。
