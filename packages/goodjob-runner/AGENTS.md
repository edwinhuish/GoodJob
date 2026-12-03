# AGENTS.md — packages/goodjob-runner

包名 `@goodjob/local-runner`，ESM，TypeScript 编译到 `dist/`，提供 `goodjob-runner` 命令。
本机常驻进程：主动连接 CRM 领取结构化 Codex 任务并回传结果，**不开放本机端口、不接受
任意 Shell 命令**。

## 结构

| 路径                       | 内容                                                           |
| -------------------------- | -------------------------------------------------------------- |
| `src/cli.ts`               | 命令入口：`pair` / `doctor` / `start`                          |
| `src/runner.ts`            | 任务循环、心跳、结果回传                                       |
| `src/client.ts`            | CRM 服务端 HTTP 客户端                                         |
| `src/config.ts`            | `~/.goodjob/runner.json` 读写（权限 0600）                     |
| `src/codex-adapter.ts`     | Codex CLI 接入（macOS 优先用 ChatGPT 桌面版内置 CLI）          |
| `src/muse-adapter.ts`      | Muse 适配层                                                    |
| `src/workbuddy-adapter.ts` | WorkBuddy 适配层                                               |
| `src/browser-service.ts`   | 独立受控浏览器：Playwright MCP + 本机 Chrome，仅监听 127.0.0.1 |
| `src/types.ts`             | 任务与协议类型                                                 |
| `src/runner-test.ts`       | 自测脚本                                                       |

## 约束

- `package.json` 声明 `files: ["dist", "README.md"]`：`README.md` 是发布内容的一部分，
  不能移走。`bin` 指向 `dist/cli.js`，`clean` 只能删 `dist`。
- 本机端口只绑 `127.0.0.1`（MCP 与 Chrome CDP 端口都是），若要新增监听端口必须遵循这条。
- 浏览器资料与输出分别在 `~/.goodjob/browser-profile`、`~/.goodjob/browser-output`，
  不读取用户个人 Chrome 的历史 / Cookie / 登录态。
- 环境变量：`GOODJOB_RUNNER_CONFIG`、`GOODJOB_CODEX_BIN`、`GOODJOB_BROWSER_*`。

## 测试与构建

- `pnpm test`：`cross-env NODE_ENV=test tsx src/runner-test.ts`，无外部依赖。
- `pnpm build` / `pnpm typecheck` 走 `tsc -p tsconfig.json`。只有 `dist` 会被发布。
