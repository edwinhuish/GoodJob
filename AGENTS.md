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

- `build/build.mjs` 是平台无关的构建层：用 `pnpm --filter <包> run build` 复用各包自身
  构建脚本，得到后端 / 前端 / Communication 的产物。mac / win 打包脚本都先调用它，不要
  在打包脚本里重新实现编译。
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
- 本地构建镜像用 `build/docker/build.sh [服务...]`，它对每个镜像直接执行 `docker build`
  （不依赖 Docker Compose）；Dockerfile 先 builder 阶段在容器内跑各包 build 脚本，再
  runtime 阶段装生产依赖并放入产物。runtime 是最后阶段，`docker build` 不带 target 时默认
  产出它，与 CI 一致。
- Windows 安装包是自包含 portable 产物，客户机没有 Node；`build/*/payload` 里的脚本
  只能是 shell / cmd / PowerShell。
- `build/mac/build.mjs`、`build/win/build.mjs` 会从仓库根复制 `LICENSE`、`NOTICE` 与
  `docs/THIRD_PARTY_NOTICES.md` 进产物。移动上述文件必须同步改对应路径。
- 平台入口脚本只做环境引导：`build/mac/build.sh`、`build/win/build.ps1` 负责下载并校验
  Node / pnpm、导出 `GOODJOB_*` 环境变量、`pnpm install`，随后只调用各自的 `build.mjs`；
  打包步骤（组装、嵌入运行时、归档）全部在 `build.mjs` 内完成，不要往入口脚本里加业务逻辑。
- Windows 的启动/停止/诊断/更新脚本由 `build/win/build.ps1` 从 `build/win/payload` 安装到
  `runtime/` 与包根，调整载荷文件名或映射需同步改 `build.ps1`。

## 测试

- 后端的 `pnpm test` 是一条串行执行长列表自测脚本（`tsx src/*-test.ts`）的命令，不是
  测试框架；新增用例要在 `packages/backend/package.json` 的 `test` 里显式登记。
- `pnpm test:mysql` 需要真实 MySQL，走 `scripts/run-with-profile.mjs test`。
- 改打包或部署脚本时，至少跑 `bash -n`（mac/deploy）或 `node --check`（`.mjs`），
  再用临时目录验证一次实际行为，不要只靠语法检查。

## 提交规范

- 每次修改都是一个独立、可回滚的修改单元：开发、自测、验证完成后**立即 `git commit`**。
- 一个 commit 只做一件事；禁止把多个不相关修改合进同一个 commit。
- 提交信息说明**改了什么、为什么改**（遵循仓库已有的 `type(scope): 摘要` 风格）。
- 默认**只 commit，不 push**，除非用户明确要求推送。

## 安全与凭据

- `shared/.env`、`secrets/` 下的文件、`packages/whatsapp-plugin/.data/` 都不得提交。
- 部署只有一份 `.env`（以仓库根 `.env.example` 为模板，`install.sh` 复制到 `shared/`）；
  生产密钥由 `deploy/generate-secrets.sh` 生成写入 `.env` 与 `secrets/`，不写进样例文件。
- 物流查询等业务配置在网页端「系统设置」中修改，保存后立即生效，不写进 `.env`。
- 前端不得直连数据库或第三方厂商 API；外部调用统一经后端。

## 文档约定

- 项目级说明写 `docs/`；包内使用说明留在该包的 `README.md`（`@goodjob/local-runner`
  的 `package.json` 声明了 `files: ["README.md"]`，移动会破坏 npm 包内容）。
- AI 技能包（`packages/backend/resources/agent-skills`、`packages/whatsapp-plugin/skills`）
  是运行时资源，随产物分发，不算文档，不要迁移。
