# GoodJob CRM 文档索引

`docs/` 只放仓库级（workspace 级）文档。根 `README.md`、各 `packages/*` 下的文档
（`README.md`、包内 `docs/`、`skills/**/SKILL.md`）属于包自己的说明或运行时资源，
留在包内，不迁移到此处。

## 目录结构

| 路径                                      | 内容                                 |
| ----------------------------------------- | ------------------------------------ |
| `docs/AUTHORS.md`                         | 贡献者、版权署名                     |
| `docs/THIRD_PARTY_NOTICES.md`             | 第三方组件版本、许可证与归属         |
| `docs/deployment/DOCKER-BAOTA-INSTALL.md` | 宝塔面板 + Docker 生产部署与升级手册 |

## 相关文档（保留在原位）

| 路径                                                     | 说明                                       |
| -------------------------------------------------------- | ------------------------------------------ |
| `README.md`                                              | 项目总览、目录职责、开发与发布流程         |
| `packages/whatsapp-plugin/README.md`                     | Communication 服务开发说明                 |
| `packages/whatsapp-plugin/docs/ARCHITECTURE.md`          | Communication 服务架构、数据模型、安全边界 |
| `packages/whatsapp-plugin/docs/PRODUCTION_DEPLOYMENT.md` | Communication 生产部署、迁移与验收门禁     |
| `packages/whatsapp-plugin/THIRD_PARTY_NOTICES.md`        | 插件专属上游组件声明，随 npm 包发布        |
| `packages/goodjob-runner/README.md`                      | 本地 Runner 使用说明，随 npm 包发布        |
| `packages/backend/resources/agent-skills/`               | AI 智能体技能包（运行时资源）              |

## 维护约定

- 新增项目级文档写入 `docs/`，按主题建子目录，不要散落在 `deploy/` 或各 package 下。
- 包内文档（`packages/*/docs/`）留在包内，不并入 `docs/`；它们和包一起发布，用相对路径引用。
- 移动文档后同步更新调用方：`build/win/build.mjs` 会从 `docs/THIRD_PARTY_NOTICES.md`
  复制到 Windows 产物，`build/win/build.ps1` 会从 `build/win/payload` 安装启动器等脚本；
  README 与 package README 中的链接需一并修正。
- 各层模块约定见对应的 `AGENTS.md`。
