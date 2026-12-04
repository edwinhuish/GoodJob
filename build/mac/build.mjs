// macOS 打包逻辑，由 build/mac/build.sh 用脚本自带的独立 Node 执行。
// build.sh 只负责准备 Node / pnpm 运行时并调用本文件，全部打包步骤都在这里完成；
// 通用能力见 build/common.mjs 与 build/archive.mjs。
//
// 用法（由 build.sh 调用）：
//   node build.mjs build [version]   完整流水线：编译 → 混淆 → production 依赖 →
//                                    组装 → 嵌入 Node → 归档为
//                                    dist-packages/goodjob-crm-v<version>-mac.tar.gz
import fs from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import {
  DIST_DIR,
  NODE_BIN,
  PNPM_BIN,
  PROJECT_ROOT,
  copyTree,
  ensureDir,
  fail,
  log,
  positionalArgs,
  removeTree,
  run,
  warn,
} from "../common.mjs";
import { createTarGz } from "../archive.mjs";
import { buildWorkspace } from "../build.mjs";

const BUILD_DIR = path.join(PROJECT_ROOT, ".build", "mac");
const PAYLOAD_DIR = path.join(PROJECT_ROOT, "build", "mac", "payload");

// 发行包的 .env 固定为 mac 便携版的运行参数，不要随开发机环境变化。
const ENV_FILE = `CRM_STORE=mysql
NODE_ENV=production
PORT=4188
BACKEND_HOST=127.0.0.1
CORS_ORIGINS=http://127.0.0.1:4188,http://localhost:4188
SESSION_COOKIE_SECURE=false
ENABLE_API_DOCS=false
CRM_SEED_DEVELOPMENT_DATA=true
PROSPECT_WORKER_ENABLED=false
PROSPECT_QUEUE_REQUIRED=false
REDIS_URL=
`;

const UPDATE_CONFIG_FILE = `${JSON.stringify(
  {
    mirrorUrl: "",
    currentVersion: "",
    autoCheck: true,
    channel: "stable",
  },
  null,
  2,
)}\n`;

// 混淆后端代码；未安装 javascript-obfuscator 时降级为原样代码。
async function obfuscateBackend() {
  log("混淆后端代码...");
  const probe = await run(PNPM_BIN, ["exec", "javascript-obfuscator", "--version"], {
    allowFailure: true,
  });
  if (probe.code !== 0) {
    warn("javascript-obfuscator 未安装，跳过混淆 (源码保护降级)");
    return;
  }
  const backendDist = path.join(PROJECT_ROOT, "packages", "backend", "dist");
  if (!existsSync(backendDist)) fail("后端未产出 dist，构建步骤可能失败");
  const obfuscatedDir = path.join(BUILD_DIR, "backend-obfuscated");
  await ensureDir(obfuscatedDir);
  const obfuscate = await run(
    PNPM_BIN,
    [
      "exec",
      "javascript-obfuscator",
      backendDist,
      "--output",
      obfuscatedDir,
      "--compact",
      "true",
      "--control-flow-flattening",
      "true",
      "--control-flow-flattening-threshold",
      "0.75",
      "--dead-code-injection",
      "true",
      "--dead-code-injection-threshold",
      "0.4",
      "--string-array",
      "true",
      "--string-array-encoding",
      "base64",
      "--string-array-threshold",
      "0.75",
      "--rename-globals",
      "false",
      "--self-defending",
      "true",
    ],
    { allowFailure: true },
  );
  if (obfuscate.code !== 0) {
    warn("混淆失败，使用未混淆代码");
    await copyTree(backendDist, obfuscatedDir);
  }
  log("后端代码混淆完成");
}

// pnpm 的依赖分散在 .pnpm 虚拟仓库中且顶层是相对符号链接，
// 手工复制会得到悬空链接并丢失传递依赖，因此用 pnpm deploy 生成自包含依赖树。
async function prepareProductionModules() {
  log("准备 production 依赖...");
  const deployDir = path.join(BUILD_DIR, "deploy");
  // pnpm v10 默认只允许在 inject-workspace-packages=true 的工作区执行 deploy，
  // 本仓库使用传统（非注入）布局，必须显式加 --legacy 才能生成同样的依赖树。
  await run(PNPM_BIN, [
    "deploy",
    "--legacy",
    "--filter",
    "goodjob-crm-backend",
    "--prod",
    deployDir,
  ]);
  if (!existsSync(path.join(deployDir, "node_modules"))) fail("pnpm deploy 未生成 node_modules");
  const prodModulesDir = path.join(BUILD_DIR, "node_modules");
  await fs.cp(path.join(deployDir, "node_modules"), prodModulesDir, {
    recursive: true,
    dereference: false,
  });
  const topLevel = await fs.readdir(prodModulesDir);
  log(`Production 依赖准备完成（${topLevel.length} 个顶层包）`);
}

// 后端代码（混淆优先）与 node_modules 必须保留 .pnpm 相对符号链接，
// 因此不能用 rsync/cp 的默认行为，统一用 Node 复制。
async function assembleBackend(packageDir) {
  const obfuscatedDir = path.join(BUILD_DIR, "backend-obfuscated");
  await copyTree(
    existsSync(obfuscatedDir)
      ? obfuscatedDir
      : path.join(PROJECT_ROOT, "packages", "backend", "dist"),
    path.join(packageDir, "backend", "dist"),
  );
  await fs.cp(
    path.join(BUILD_DIR, "node_modules"),
    path.join(packageDir, "backend", "node_modules"),
    { recursive: true, dereference: false },
  );
}

async function assemblePackage(packageDir, version) {
  log("组装包结构");
  await ensureDir(path.join(packageDir, "backend"));
  await ensureDir(path.join(packageDir, "frontend"));

  await assembleBackend(packageDir);

  await copyTree(
    path.join(PROJECT_ROOT, "packages", "frontend", "dist"),
    path.join(packageDir, "frontend", "dist"),
  );

  const backendDir = path.join(PROJECT_ROOT, "packages", "backend");
  await fs.copyFile(
    path.join(backendDir, "schema.mysql.sql"),
    path.join(packageDir, "backend", "schema.mysql.sql"),
  );
  const fullSql = path.join(backendDir, "goodjob_crm.full.sql");
  if (existsSync(fullSql)) {
    await fs.copyFile(fullSql, path.join(packageDir, "backend", "goodjob_crm.full.sql"));
  }
  // 运行时按 dist/../resources 定位资源
  const resourcesDir = path.join(backendDir, "resources");
  if (existsSync(resourcesDir)) {
    await copyTree(resourcesDir, path.join(packageDir, "backend", "resources"));
  }

  await fs.writeFile(
    path.join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "goodjob-crm",
        version,
        platform: "mac",
        buildDate: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await fs.writeFile(path.join(packageDir, ".env"), ENV_FILE, "utf8");
  await fs.writeFile(path.join(packageDir, "update-config.json"), UPDATE_CONFIG_FILE, "utf8");

  const launcher = path.join(PAYLOAD_DIR, "launcher.sh");
  if (!existsSync(launcher)) fail(`找不到 macOS 启动器：${launcher}`);
  await fs.copyFile(launcher, path.join(packageDir, "launcher.sh"));
  await fs.chmod(path.join(packageDir, "launcher.sh"), 0o755);

  for (const file of ["LICENSE", "NOTICE", path.join("docs", "THIRD_PARTY_NOTICES.md")]) {
    await fs.copyFile(path.join(PROJECT_ROOT, file), path.join(packageDir, path.basename(file)));
  }
}

// 嵌入构建用的独立 Node 二进制，避免客户机二次下载。
async function embedNode(packageDir) {
  if (!existsSync(NODE_BIN)) fail(`找不到构建用 Node 二进制：${NODE_BIN}`);
  await fs.copyFile(NODE_BIN, path.join(packageDir, "node"));
  await fs.chmod(path.join(packageDir, "node"), 0o755);
}

async function archive(packageDir, version) {
  log("打包压缩...");
  await ensureDir(DIST_DIR);
  const outputFile = path.join(DIST_DIR, `goodjob-crm-v${version}-mac.tar.gz`);
  await createTarGz(packageDir, outputFile);
  const { size } = await fs.stat(outputFile);
  log(`产物：${outputFile}（${(size / 1024 / 1024).toFixed(1)} MB）`);
}

async function build(versionArgument) {
  const productConfig = JSON.parse(
    await fs.readFile(path.join(PROJECT_ROOT, "packages", "frontend", "package.json"), "utf8"),
  );
  const version = versionArgument || productConfig.version;
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$/u.test(version)) {
    fail(`版本号格式无效：${version}`);
  }

  log("清理旧构建目录");
  await removeTree(BUILD_DIR);
  const packageDir = path.join(BUILD_DIR, "goodjob-crm");
  await ensureDir(packageDir);

  log(`构建各包（后端 / 前端 / Communication）并准备 production 依赖（版本 ${version}）`);
  await buildWorkspace();
  await obfuscateBackend();
  await prepareProductionModules();

  await assemblePackage(packageDir, version);

  log("嵌入 Node.js 运行时");
  await embedNode(packageDir);

  await archive(packageDir, version);

  await removeTree(BUILD_DIR);
  log("临时构建目录已清理");
  log("构建完成!");
  log(`  版本: v${version} / 平台: mac`);
  log(`  文件: ${path.join(DIST_DIR, `goodjob-crm-v${version}-mac.tar.gz`)}`);
  log("  用户解压后运行 launcher.sh，浏览器打开 http://localhost:4188");
}

async function main() {
  const [task, ...rest] = positionalArgs();
  if (task === "build") return build(rest[0]);
  fail(`未知任务：${task}`);
}

try {
  await main();
} catch (error) {
  fail(error?.message || String(error));
}
