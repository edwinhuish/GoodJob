# AGENTS.md — 仓库根

本文件描述整个仓库的通用约定。进入某个 `packages/*` 子目录工作时，先读该目录下的
`AGENTS.md`，它记录的模块级约束优先于本文。

## 项目性质

GoodJob CRM：面向外贸销售团队的客户管理系统。pnpm monorepo，TypeScript + ESM，
数据统一落在 MySQL。后端与前端分离部署，Communication（WhatsApp）是独立服务。

## 目录职责

三类目录职责不混放，新增文件前先确认归属：

| 目录        | 放什么                                         | 不放什么                    |
| ----------- | ---------------------------------------------- | --------------------------- |
| `packages/` | 可独立构建的工作区包                           | 跨包的临时脚本              |
| `scripts/`  | 只在开发机运行的 `.mjs` 脚本                   | 部署期才能运行的脚本        |
| `build/`    | 构建入口、多平台打包逻辑、镜像定义、安装包载荷 | 运行时业务代码              |
| `deploy/`   | 生产部署的 Compose、环境样例与运维脚本         | 开发期工具                  |
| `docs/`     | 项目级文档，按主题分子目录                     | 各包的 README、运行时技能包 |

- `build/common.mjs`、`build/archive.mjs` 是两个平台共用的打包能力，平台专有逻辑在
  `build/mac/`、`build/win/`。改公共函数后两个平台都要验证。
- `deploy/lib.sh` 是所有运维脚本共用的函数库（包根解析、Compose 调用、数据卷归档/恢复）。
  新增运维脚本 source 它，不要复制这些实现。
- 文档索引见 `docs/README.md`。

## 命令作用域

- 仓库根：`pnpm run build|clean|typecheck|test` 按依赖拓扑递归全部包。
- 单包内：`pnpm run <script>` 只作用于该包，且不依赖根目录脚本，可单独构建。
- 只操作某个包：`pnpm --filter <包名> run <script>`。
- 发行打包不走根 `package.json`，直接执行 `build/mac/build.sh` 或 `build/win/build.ps1`。

## 构建与发布

- 容器镜像只由 CI（`.github/workflows/release.yml`）从 `build/docker` 构建并推送到
  `ghcr.io/edwinhuish/goodjob-{backend,gateway,communication}`。服务器只按 tag 拉取，
  不在本地编译。不要在生产脚本里加 `docker compose build`。
- Windows 安装包是自包含 portable 产物，客户机没有 Node；`build/*/payload` 里的脚本
  只能是 shell / cmd / PowerShell。
- `build/win/build.mjs` 会从仓库根复制 `LICENSE`、`NOTICE` 与 `docs/THIRD_PARTY_NOTICES.md`
  进产物。移动这几个文件必须同步改该处路径。

## 测试

- 后端的 `pnpm test` 是一条串行执行长列表自测脚本（`tsx src/*-test.ts`）的命令，不是
  测试框架；新增用例要在 `packages/backend/package.json` 的 `test` 里显式登记。
- `pnpm test:mysql` 需要真实 MySQL，走 `scripts/run-with-profile.mjs test`。
- 改打包或部署脚本时，至少跑 `bash -n`（mac/deploy）或 `node --check`（`.mjs`），
  再用临时目录验证一次实际行为，不要只靠语法检查。

## 安全与凭据

- `deploy.env`、`secrets/` 下的文件、`packages/whatsapp-plugin/.data/` 都不得提交。
- 生产密钥由 `deploy/configure.sh` 交互生成，不写进仓库任何样例文件。
- 前端不得直连数据库或第三方厂商 API；外部调用统一经后端。

## 文档约定

- 项目级说明写 `docs/`；包内使用说明留在该包的 `README.md`（`@goodjob/local-runner`
  的 `package.json` 声明了 `files: ["README.md"]`，移动会破坏 npm 包内容）。
- AI 技能包（`packages/backend/resources/agent-skills`、`packages/whatsapp-plugin/skills`）
  是运行时资源，随产物分发，不算文档，不要迁移。
