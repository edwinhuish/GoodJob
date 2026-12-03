# AGENTS.md — packages/backend

包名 `goodjob-crm-backend`，ESM，TypeScript 编译到 `dist/`。CRM 的 HTTP API、数据访问、
定时任务与 AI 能力的唯一后端。

## 结构

| 路径                                                     | 内容                                                |
| -------------------------------------------------------- | --------------------------------------------------- |
| `src/server.ts` / `server-core.ts` / `server-network.ts` | 启动入口、核心装配、网络与端口                      |
| `src/app-settings.ts`                                    | 环境变量与运行配置解析                              |
| `src/routes/`                                            | 路由层（31 个文件，每个业务域一个）                 |
| `src/iam/`                                               | 权限、角色、审批图、平台 MFA                        |
| `src/integrations/`                                      | 外部集成控制面：连接器目录、凭据保险箱、OAuth、队列 |
| `src/kb-training/`                                       | 知识库训练与资料抽取                                |
| `src/exchange/`                                          | Excel 交换                                          |
| `schema.mysql.sql`                                       | 全量建表脚本（132 张表），MySQL 唯一事实来源        |
| `src/migrate-mysql.ts`                                   | 迁移执行器                                          |
| `resources/`                                             | 运行时资源：AI 技能包、知识库种子、文档模板、字体   |
| `uploads/`                                               | 本地上传目录（生产挂载为数据卷）                    |

## 数据与迁移

- 只有 MySQL。新增表或列时同时更新 `schema.mysql.sql` 与迁移脚本，二者不能只改一边。
- 迁移必须是幂等的，部署时 `backend-migrate` 服务会重复执行。
- 业务逻辑不下推到数据库触发器；SQL 集中在仓储层，路由层不直接拼 SQL。

## 测试

- `pnpm test` 是一长串 `tsx src/*-test.ts` 的串行命令，不是测试框架。新增用例必须手工
  追加到 `packages/backend/package.json` 的 `test`（或 `pretest`）里，否则永远不会跑。
- 命名约定：源码 `xxx.ts` 配 `xxx-test.ts` 同目录。
- `test:mysql:suite` 需要真实 MySQL，由根目录 `pnpm test:mysql` 通过 profile 启动。
- 涉及权限、加密、审批的改动，至少跑 `test:iam`、`test:security`、`test:approval`。

## 约定

- 环境变量统一在 `app-settings.ts` 收敛，其他文件不直接读 `process.env`。
- 加密密钥（JWT、MFA、凭据、游标等）从 secret 文件注入，代码里不设默认值。
- 第三方厂商调用集中在 provider 层，路由与业务层不直接发外部请求。
- `resources/agent-skills/**` 是打进产物的运行时资源，改内容等于改 AI 行为，需要同步
  更新对应技能说明。
- 上传文件写入 `uploads/`，不要写包内其他目录；生产环境该目录是持久卷。
