// 按数据库档位注入环境变量后执行命令：node scripts/run-with-profile.mjs <profile> <命令...>
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

const profile = String(process.argv[2] || "").trim();
// 支持 `--store=sqlite|mysql` 覆盖存储模式，用于 pnpm dev:mysql / db:migrate:dev 这类明确指定 MySQL 的入口。
const rawArgs = process.argv.slice(3);
const storeFlag = rawArgs.find((arg) => arg.startsWith("--store="));
const forcedStore = storeFlag ? storeFlag.slice("--store=".length) : "";
const command = rawArgs.filter((arg) => !arg.startsWith("--store="));
// 与 scripts/crm-control.mjs 中 Docker 容器参数保持一致（库名受 database-profile.ts 开发档校验约束），
// 零配置也能连上本地 MySQL 容器。
const defaultMysqlUrl = "mysql://goodjob:goodjob@127.0.0.1:3306/goodjob_crm_dev";
const profileFiles = {
  personal: ".env.personal.local",
  development: ".env.development.local",
  test: ".env.test.local",
};

if (!(profile in profileFiles) || !command.length) {
  console.error(
    "用法：node scripts/run-with-profile.mjs " + "<personal|development|test> <command...>",
  );
  process.exit(2);
}

const projectRoot = resolve(import.meta.dirname, "..");
const envPath = resolve(projectRoot, profileFiles[profile]);

function runCommand(env) {
  const child = spawn(command[0], command.slice(1), {
    cwd: projectRoot,
    env,
    stdio: "inherit",
  });
  child.once("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

function parseEnv(text) {
  const result = {};
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const index = trimmed.indexOf("=");
    const key = trimmed.slice(0, index).trim();
    const value = trimmed
      .slice(index + 1)
      .trim()
      .replace(/^["']|["']$/gu, "");
    if (key) result[key] = value;
  }
  return result;
}

if (!existsSync(envPath)) {
  // development 档允许零配置启动：没有本地配置文件时默认走 SQLite 本地文件库，
  // 首次 pnpm dev 即可运行，无需手工准备 .env.development.local。
  if (profile !== "development") {
    console.error(`缺少本地配置 ${profileFiles[profile]}，请先运行 pnpm run db:profiles:provision`);
    process.exit(2);
  }
  const fallbackEnv = { ...process.env };
  delete fallbackEnv.DATABASE_URL;
  delete fallbackEnv.MYSQL_URL;
  delete fallbackEnv.GOODJOB_ENV_FILE;
  if (!fallbackEnv.PORT) fallbackEnv.PORT = "4190";
  if (!fallbackEnv.VITE_API_TARGET) fallbackEnv.VITE_API_TARGET = "http://127.0.0.1:4190";
  fallbackEnv.APP_DATABASE_PROFILE = "development";
  if (forcedStore === "mysql") {
    fallbackEnv.CRM_STORE = "mysql";
    fallbackEnv.DATABASE_URL = process.env.DATABASE_URL || process.env.MYSQL_URL || defaultMysqlUrl;
    // MySQL 档只在 test/e2e 或显式开关时灌演示数据，开发档默认打开以便开箱可演示。
    fallbackEnv.CRM_SEED_DEVELOPMENT_DATA = "true";
    console.log("GoodJob CRM 启动档位：development；数据库：MySQL（Docker 容器默认配置）");
  } else {
    fallbackEnv.CRM_STORE = "sqlite";
    console.log("GoodJob CRM 启动档位：development；数据库：SQLite（本地文件，默认配置）");
  }
  runCommand(fallbackEnv);
} else {
  const profileEnv = parseEnv(readFileSync(envPath, "utf8"));
  if (profileEnv.APP_DATABASE_PROFILE !== profile) {
    console.error(`${profileFiles[profile]} 的 APP_DATABASE_PROFILE 与启动档位不一致`);
    process.exit(2);
  }

  const childEnv = { ...process.env };
  delete childEnv.DATABASE_URL;
  delete childEnv.MYSQL_URL;
  Object.assign(childEnv, profileEnv, {
    GOODJOB_ENV_FILE: envPath,
  });
  if (forcedStore === "mysql") {
    childEnv.CRM_STORE = "mysql";
    childEnv.DATABASE_URL = profileEnv.DATABASE_URL || profileEnv.MYSQL_URL || defaultMysqlUrl;
    childEnv.CRM_SEED_DEVELOPMENT_DATA =
      process.env.CRM_SEED_DEVELOPMENT_DATA || profileEnv.CRM_SEED_DEVELOPMENT_DATA || "true";
  } else if (forcedStore === "sqlite") {
    childEnv.CRM_STORE = "sqlite";
    delete childEnv.DATABASE_URL;
    delete childEnv.MYSQL_URL;
  }

  const selectedDatabase = (() => {
    try {
      const rawUrl = childEnv.DATABASE_URL || childEnv.MYSQL_URL;
      return rawUrl ? decodeURIComponent(new URL(rawUrl).pathname.slice(1)) : "临时测试库";
    } catch {
      return "配置无效";
    }
  })();
  console.log(`GoodJob CRM 启动档位：${profile}；数据库：${selectedDatabase}`);

  runCommand(childEnv);
}
