// macOS 启动包打包逻辑，由 build/mac/build.sh 用脚本自带的独立 Node 执行。
// 只放 macOS 专有的步骤；通用能力见 build/common.mjs 与 build/archive.mjs。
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

// 需要打进产物的资源（客户机运行所需），统一放 payload。
const PAYLOAD_DIR = path.join(PROJECT_ROOT, "build", "mac", "payload");
const BUILD_DIR = path.join(PROJECT_ROOT, ".build", "mac");

const [versionArgument = "1.0.0"] = positionalArgs();
const VERSION = versionArgument;

async function step1CompileBackend() {
  log("Step 1/6: 编译后端 TypeScript...");
  await run(PNPM_BIN, ["exec", "tsc", "-p", "tsconfig.json"], {
    cwd: path.join(PROJECT_ROOT, "packages", "backend"),
  });
  log("后端编译完成 -> backend/dist/");
}

async function step2ObfuscateBackend() {
  log("Step 2/6: 混淆后端代码...");
  const probe = await run(PNPM_BIN, ["exec", "javascript-obfuscator", "--version"], {
    allowFailure: true,
  });
  if (probe.code !== 0) {
    warn("javascript-obfuscator 未安装，跳过混淆 (源码保护降级)");
    return;
  }
  const obfuscatedDir = path.join(BUILD_DIR, "backend-obfuscated");
  await ensureDir(obfuscatedDir);
  const obfuscate = await run(
    PNPM_BIN,
    [
      "exec",
      "javascript-obfuscator",
      path.join(PROJECT_ROOT, "packages", "backend", "dist"),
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
    await copyTree(path.join(PROJECT_ROOT, "packages", "backend", "dist"), obfuscatedDir);
  }
  log("后端代码混淆完成");
}

async function step3BuildFrontend() {
  log("Step 3/6: 构建前端...");
  await run(PNPM_BIN, ["exec", "vite", "build"], {
    cwd: path.join(PROJECT_ROOT, "packages", "frontend"),
  });
  log("前端构建完成 -> frontend/dist/");
}

async function step4PrepareProductionModules() {
  log("Step 4/6: 准备 production 依赖...");
  // pnpm 的依赖分散在 .pnpm 虚拟仓库中且顶层是相对符号链接，
  // 手工复制会得到悬空链接并丢失传递依赖，因此用 pnpm deploy 生成自包含依赖树。
  const deployDir = path.join(BUILD_DIR, "deploy");
  await run(PNPM_BIN, ["deploy", "--filter", "goodjob-crm-backend", "--prod", deployDir]);
  if (!existsSync(path.join(deployDir, "node_modules"))) fail("pnpm deploy 未生成 node_modules");
  const prodModulesDir = path.join(BUILD_DIR, "node_modules");
  await fs.cp(path.join(deployDir, "node_modules"), prodModulesDir, {
    recursive: true,
    dereference: false,
  });
  const topLevel = await fs.readdir(prodModulesDir);
  log(`Production 依赖准备完成（${topLevel.length} 个顶层包）`);
}

const ENV_TEMPLATE = `CRM_STORE=mysql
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

const UPDATE_CONFIG_TEMPLATE = {
  mirrorUrl: "",
  currentVersion: "",
  autoCheck: true,
  channel: "stable",
};

async function step5AssemblePackage() {
  log("Step 5/6: 组装包结构...");
  const packageDir = path.join(BUILD_DIR, "goodjob-crm");
  await removeTree(packageDir);
  await ensureDir(packageDir);

  // 5.1 后端代码：优先用混淆产物
  const obfuscatedDir = path.join(BUILD_DIR, "backend-obfuscated");
  await copyTree(
    existsSync(obfuscatedDir)
      ? obfuscatedDir
      : path.join(PROJECT_ROOT, "packages", "backend", "dist"),
    path.join(packageDir, "backend", "dist"),
  );

  // 5.2 前端代码
  await copyTree(
    path.join(PROJECT_ROOT, "packages", "frontend", "dist"),
    path.join(packageDir, "frontend", "dist"),
  );

  // 5.3 node_modules（保留 .pnpm 虚拟仓库与相对符号链接）
  await fs.cp(
    path.join(BUILD_DIR, "node_modules"),
    path.join(packageDir, "backend", "node_modules"),
    {
      recursive: true,
      dereference: false,
    },
  );

  // 5.4 数据库 schema 与全量数据
  await fs.copyFile(
    path.join(PROJECT_ROOT, "packages", "backend", "schema.mysql.sql"),
    path.join(packageDir, "backend", "schema.mysql.sql"),
  );
  const fullSql = path.join(PROJECT_ROOT, "packages", "backend", "goodjob_crm.full.sql");
  if (existsSync(fullSql))
    await fs.copyFile(fullSql, path.join(packageDir, "backend", "goodjob_crm.full.sql"));

  // 5.5 运行时资源：与 backend/dist 同级，运行时按 dist/../resources 定位
  const resourcesDir = path.join(PROJECT_ROOT, "packages", "backend", "resources");
  if (existsSync(resourcesDir))
    await copyTree(resourcesDir, path.join(packageDir, "backend", "resources"));

  // 5.6 版本信息
  await fs.writeFile(
    path.join(packageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "goodjob-crm",
        version: VERSION,
        platform: "mac",
        buildDate: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  // 5.7 环境配置模板
  await fs.writeFile(path.join(packageDir, ".env"), ENV_TEMPLATE, "utf8");

  // 5.8 启动器（payload 资源）
  await fs.copyFile(path.join(PAYLOAD_DIR, "launcher.sh"), path.join(packageDir, "launcher.sh"));
  await fs.chmod(path.join(packageDir, "launcher.sh"), 0o755);

  // 5.9 更新模块配置
  await fs.writeFile(
    path.join(packageDir, "update-config.json"),
    `${JSON.stringify(UPDATE_CONFIG_TEMPLATE, null, 2)}\n`,
    "utf8",
  );

  // 5.10 许可证与第三方声明（与 Windows 包保持一致）
  for (const file of ["LICENSE", "NOTICE", path.join("docs", "THIRD_PARTY_NOTICES.md")]) {
    await fs.copyFile(path.join(PROJECT_ROOT, file), path.join(packageDir, path.basename(file)));
  }

  log("包结构组装完成");
  return packageDir;
}

// 直接把构建用的独立 Node 二进制复制进产物，避免二次下载。
async function step6EmbedNodeRuntime(packageDir) {
  log("Step 6/6: 嵌入 Node.js 运行时...");
  if (!existsSync(NODE_BIN)) fail(`找不到构建用 Node 二进制：${NODE_BIN}`);
  await fs.copyFile(NODE_BIN, path.join(packageDir, "node"));
  await fs.chmod(path.join(packageDir, "node"), 0o755);
  log("Node.js 运行时已嵌入");
}

async function step7Archive(packageDir) {
  log("打包压缩...");
  await ensureDir(DIST_DIR);
  const outputFile = path.join(DIST_DIR, `goodjob-crm-v${VERSION}-mac.tar.gz`);
  await createTarGz(packageDir, outputFile);

  const { size } = await fs.stat(outputFile);
  log("");
  log("═══════════════════════════════════════════════════════");
  log("  构建完成!");
  log(`  版本: v${VERSION}`);
  log("  平台: mac");
  log(`  文件: ${outputFile}`);
  log(`  体积: ${(size / 1024 / 1024).toFixed(1)} MB`);
  log("═══════════════════════════════════════════════════════");
  log("");
  log("下一步:");
  log("  1. 将包分发给用户");
  log("  2. 用户解压后运行 launcher.sh");
  log("  3. 浏览器打开 http://localhost:4188");
}

async function main() {
  log(`开始构建 GoodJob CRM v${VERSION} for mac`);

  if (!existsSync(path.join(PROJECT_ROOT, "packages", "backend", "package.json"))) {
    fail("未找到 packages/backend/package.json，请在项目根目录运行");
  }
  if (!existsSync(PAYLOAD_DIR)) fail(`未找到资源目录：${PAYLOAD_DIR}`);

  log("清理旧构建目录...");
  await removeTree(BUILD_DIR);
  await ensureDir(BUILD_DIR);

  await step1CompileBackend();
  await step2ObfuscateBackend();
  await step3BuildFrontend();
  await step4PrepareProductionModules();
  const packageDir = await step5AssemblePackage();
  await step6EmbedNodeRuntime(packageDir);
  await step7Archive(packageDir);

  await removeTree(BUILD_DIR);
  log("临时构建目录已清理");
}

try {
  await main();
} catch (error) {
  fail(error?.message || String(error));
}
