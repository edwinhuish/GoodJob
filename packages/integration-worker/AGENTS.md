# AGENTS.md — packages/integration-worker

包名 `goodjob-crm-integration-worker`，ESM，TypeScript 编译到 `dist/`。CRM 集成任务的
执行器：从队列消费任务，按连接器驱动调用外部系统，并把结果回写。

## 结构

| 路径                                               | 内容                                                                                            |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `src/main.ts`                                      | 进程入口                                                                                        |
| `src/runtime.ts`                                   | 运行时装配：队列、仓储、驱动注册                                                                |
| `src/runtime-config.ts` / `runtime-config-test.ts` | 环境变量与运行配置解析（含自测）                                                                |
| `src/queue.ts`                                     | BullMQ 队列与任务调度                                                                           |
| `src/integration-execution.ts`                     | 单次集成执行的编排                                                                              |
| `src/repository.ts`                                | 数据访问（MySQL）                                                                               |
| `src/credential-vault.ts`                          | 凭据解密与生命周期                                                                              |
| `src/network-policy.ts`                            | 出站网络策略（目标地址白名单/私网拦截）                                                         |
| `src/oauth/`                                       | OAuth 客户端与类型定义                                                                          |
| `src/result-sanitizer.ts`                          | 结果脱敏，避免密钥与敏感字段外泄                                                                |
| `src/drivers/`                                     | 连接器驱动：`connector-driver.ts`（接口）、`connector-driver-registry.ts`（注册表）与各厂商实现 |
| `src/mcp/`                                         | 原生 MCP 客户端、会话管理与工具 schema                                                          |
| `tests/`                                           | 集成与边界测试（`*.ts`，由 `package.json` 的 `test` 串行执行）                                  |

## 约束

- 依赖 `@goodjob/integration-connector-sdk`（`workspace:*`），改动 SDK 后先在该包执行
  `pnpm run build`，否则这里会用到旧产物。
- 新增厂商连接器：实现 `connector-driver.ts` 的接口，在 `connector-driver-registry.ts`
  注册，并在 `tests/` 补一个合同/边界测试。不要在编排层写厂商特例。
- 所有出站请求必须经过 `network-policy.ts` 校验；不要在驱动里自行发未受控请求。
- 凭据只在 `credential-vault.ts` 解密，日志与结果必须过 `result-sanitizer.ts`。
- 环境变量统一在 `runtime-config.ts` 收敛，其他文件不直接读 `process.env`。

## 测试

- `pnpm test` 是长串 `tsx tests/*.ts` 的串行命令，不是测试框架。新增测试必须手工追加到
  `packages/integration-worker/package.json` 的 `test` 里，否则不会被执行。
- 测试默认 `NODE_ENV=test`，不连真实外部系统；需要真实服务的用例不进默认列表。
