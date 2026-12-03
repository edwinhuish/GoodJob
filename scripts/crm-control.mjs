#!/usr/bin/env node
// GoodJob CRM 本地控制台：前置环境检查、运行状态监测、启动、停止。
//
//   node scripts/crm-control.mjs doctor   # 前置环境检查
//   node scripts/crm-control.mjs status   # 运行状态
//   node scripts/crm-control.mjs start    # 后台启动 development 档（自动检查 MySQL）
//   node scripts/crm-control.mjs stop     # 只停止本控制台启动的服务组
//   node scripts/crm-control.mjs restart
//   node scripts/crm-control.mjs logs [行数]
//   node scripts/crm-control.mjs mysql-start | mysql-stop   # Docker 容器启停
//
// MySQL 走 Docker 容器（mysql:8.4），不依赖本机已安装的 MySQL 服务，
// 也不需要 sudo。安全原则：不结束任何不是自己启动的进程。
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import process from "node:process";

const projectRoot = resolve(import.meta.dirname, "..");
const stateDir = resolve(projectRoot, ".crm-control");
const pidFile = resolve(stateDir, "launcher.pid");
const logFile = resolve(stateDir, "logs/app-dev.log");
// .env.development.local 不再是必需项：run-with-profile.mjs 会给 development 档兜底配置。
const envFile = resolve(projectRoot, ".env.development.local");
const appUrl = "http://127.0.0.1:5188";
const MIN_NODE_MAJOR = 22;

// ---- Docker MySQL 配置 ----
const MYSQL_CONTAINER = process.env.GOODJOB_MYSQL_CONTAINER || "goodjob-mysql-dev";
const MYSQL_IMAGE = process.env.GOODJOB_MYSQL_IMAGE || "mysql:8.4";
const MYSQL_HOST_PORT = Number(process.env.GOODJOB_MYSQL_PORT || 3306);
const MYSQL_ROOT_PASSWORD = process.env.GOODJOB_MYSQL_ROOT_PASSWORD || "goodjob";
// 库名必须与 packages/backend/src/database-profile.ts 的开发档校验一致。
const MYSQL_DATABASE = process.env.GOODJOB_MYSQL_DATABASE || "goodjob_crm_dev";
const MYSQL_USER = process.env.GOODJOB_MYSQL_USER || "goodjob";
const MYSQL_PASSWORD = process.env.GOODJOB_MYSQL_PASSWORD || "goodjob";
// run-with-profile.mjs 为 MySQL 档生成的默认连接串，与上面的容器参数保持一致。
const defaultDatabaseUrl = `mysql://${MYSQL_USER}:${MYSQL_PASSWORD}@127.0.0.1:${MYSQL_HOST_PORT}/${MYSQL_DATABASE}`;

const services = [
  { name: "CRM 前端 (vite)", port: 5188 },
  { name: "CRM 后端 API", port: 4190, health: "http://127.0.0.1:4190/api/health" },
  { name: "WhatsApp 插件 API", port: 3100 },
  { name: "WhatsApp 插件前端", port: 5193 },
];
// 个人档后端端口：被占用说明另一档在跑，开发档仍可启动，只提示。
const personalBackendPort = 4188;

const color = process.stdout.isTTY
  ? {
      g: (s) => `\x1b[32m${s}\x1b[0m`,
      r: (s) => `\x1b[31m${s}\x1b[0m`,
      y: (s) => `\x1b[33m${s}\x1b[0m`,
      b: (s) => `\x1b[1m${s}\x1b[0m`,
      d: (s) => `\x1b[2m${s}\x1b[0m`,
    }
  : { g: String, r: String, y: String, b: String, d: String };
const OK = color.g("✔"),
  FAIL = color.r("✘"),
  WARN = color.y("!");

// ---------- 工具函数 ----------
function parseEnv(path) {
  const result = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const index = trimmed.indexOf("=");
    result[trimmed.slice(0, index).trim()] = trimmed
      .slice(index + 1)
      .trim()
      .replace(/^["']|["']$/gu, "");
  }
  return result;
}

function loadEnv() {
  return existsSync(envFile) ? parseEnv(envFile) : null;
}

function effectiveEnv() {
  const env = loadEnv() || {};
  return { ...env, DATABASE_URL: env.DATABASE_URL || defaultDatabaseUrl };
}

function mysqlTarget(env) {
  try {
    const url = new URL(env?.DATABASE_URL || "");
    return {
      host: url.hostname || "127.0.0.1",
      port: Number(url.port || 3306),
      database: decodeURIComponent(url.pathname.slice(1)),
    };
  } catch {
    return { host: "127.0.0.1", port: 3306, database: "" };
  }
}

function portOpen(port, host = "127.0.0.1", timeout = 800) {
  return new Promise((done) => {
    const socket = createConnection({ port, host });
    const finish = (value) => {
      socket.destroy();
      done(value);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

const IS_WINDOWS = process.platform === "win32";

// 找出监听某个端口的进程。lsof 只在 macOS / Linux 有，Windows 走 netstat。
function portOwner(port) {
  if (IS_WINDOWS) {
    const out = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8" }).stdout || "";
    const line = out
      .split(/\r?\n/u)
      .find((row) => new RegExp(`[:.]${port}\\s+.*LISTENING`, "u").test(row));
    const pid = line?.trim().split(/\s+/u).pop();
    return pid && /^\d+$/u.test(pid) ? { pid: Number(pid), cmd: "unknown" } : null;
  }
  const out =
    spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], { encoding: "utf8" })
      .stdout || "";
  const pid = out.match(/^p(\d+)/mu)?.[1];
  const cmd = out.match(/^c(.+)$/mu)?.[1];
  return pid ? { pid: Number(pid), cmd } : null;
}

// 用 node:http 而不是 fetch：4190 在 WHATWG fetch 的禁用端口表里（ManageSieve），fetch 会直接报 bad port。
function fetchJson(url, timeout = 2500) {
  return new Promise((done) => {
    const req = httpGet(url, { timeout }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          done(res.statusCode === 200 ? JSON.parse(body) : null);
        } catch {
          done(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(null));
  });
}

function readPid() {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function managedPid() {
  const pid = readPid();
  if (pid && alive(pid)) return pid;
  if (pid) rmSync(pidFile, { force: true }); // 残留的 PID 文件
  return null;
}

/** 收集一个进程组里所有进程的 PID（npm → concurrently → tsx/vite 都在同一组）。 */
function groupPids(pgid) {
  if (IS_WINDOWS) {
    // Windows 没有进程组概念，ps 也不存在；这里只保留组长进程，
    // 结束整棵树交给 stop() 里的 taskkill /T。
    return alive(pgid) ? [pgid] : [];
  }
  const out = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" }).stdout || "";
  return out
    .split("\n")
    .map((l) => l.trim().split(/\s+/u).map(Number))
    .filter(([pid, g]) => g === pgid && pid)
    .map(([pid]) => pid);
}

function belongsToGroup(pid, pgid) {
  // Windows 上无法可靠读取副进程的父 PID，只认组长进程，宁可漏判也不误杀。
  if (IS_WINDOWS) return pid === pgid;
  return groupPids(pgid).includes(pid);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function checkMysql(env) {
  const target = mysqlTarget(env);
  if (!(await portOpen(target.port, target.host))) {
    return { ok: false, listening: false, target, error: `${target.host}:${target.port} 未监听` };
  }
  try {
    const mysql = (await import("mysql2/promise")).default;
    const conn = await mysql.createConnection({ uri: env.DATABASE_URL, connectTimeout: 3000 });
    const [[row]] = await conn.query(
      "SELECT DATABASE() AS db, VERSION() AS version, (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE()) AS tables",
    );
    await conn.end();
    return { ok: true, listening: true, target, ...row, tables: Number(row.tables) };
  } catch (error) {
    return { ok: false, listening: true, target, error: error.message };
  }
}

// ---------- doctor：前置环境 ----------
async function doctor() {
  console.log(color.b("\n前置环境检查（development 档）\n"));
  let failures = 0;
  const line = (state, label, detail = "") => {
    if (state === FAIL) failures += 1;
    console.log(`  ${state} ${label}${detail ? color.d("  " + detail) : ""}`);
  };

  const major = Number(process.versions.node.split(".")[0]);
  line(
    major >= MIN_NODE_MAJOR ? OK : FAIL,
    `Node.js ${process.version}`,
    `需要 >= ${MIN_NODE_MAJOR}`,
  );
  const pnpmVersion = spawnSync("pnpm", ["-v"], { encoding: "utf8" });
  const pnpmOk = pnpmVersion.status === 0;
  line(
    pnpmOk ? OK : FAIL,
    `pnpm ${pnpmVersion.stdout?.trim() || "未找到"}`,
    pnpmOk ? "" : "先运行根目录的环境安装脚本（setup-node-env.sh / setup-node-env.ps1）",
  );

  for (const dir of [".", "backend", "frontend", "whatsapp-plugin"]) {
    const has = existsSync(resolve(projectRoot, dir, "node_modules"));
    line(
      has ? OK : FAIL,
      `依赖已安装：${dir === "." ? "根目录" : dir}`,
      has ? "" : "运行 pnpm install",
    );
  }

  const env = effectiveEnv();
  if (!loadEnv()) {
    line(WARN, ".env.development.local 不存在", "使用内置默认配置（SQLite，无需手工准备）");
  } else {
    line(
      env.APP_DATABASE_PROFILE === "development" ? OK : WARN,
      ".env.development.local",
      `APP_DATABASE_PROFILE=${env.APP_DATABASE_PROFILE || "(空)"}`,
    );
    line(env.CRM_STORE === "mysql" ? OK : WARN, `CRM_STORE=${env.CRM_STORE || "(默认 sqlite)"}`);
  }

  const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
  });
  const dockerOk = docker.status === 0;
  line(
    dockerOk ? OK : WARN,
    `Docker ${dockerOk ? docker.stdout.trim() : "不可用"}`,
    dockerOk ? "可用于 pnpm dev:mysql" : "可选：仅 MySQL 档需要",
  );
  if (dockerOk) {
    const db = await checkMysql(env);
    if (db.ok) line(OK, `MySQL 连接正常 ${db.version}`, `${db.db}，${db.tables} 张表`);
    else
      line(WARN, "MySQL 未运行", `${db.target.host}:${db.target.port}，运行 pnpm crm:mysql-start`);
    if (db.ok && db.tables === 0) line(WARN, "数据库是空的", "运行 pnpm db:migrate:dev");
  }

  if (env.REDIS_URL) {
    const u = new URL(env.REDIS_URL);
    const up = await portOpen(Number(u.port || 6379), u.hostname);
    line(up ? OK : env.PROSPECT_QUEUE_REQUIRED === "true" ? FAIL : WARN, "Redis", env.REDIS_URL);
  } else {
    line(OK, "Redis 未启用", "REDIS_URL 为空，队列走内存模式");
  }

  if (env.LIBREOFFICE_BIN) {
    const has = existsSync(env.LIBREOFFICE_BIN);
    line(
      has ? OK : WARN,
      "LibreOffice",
      has
        ? env.LIBREOFFICE_BIN
        : `${env.LIBREOFFICE_BIN} 不存在（文档转换不可用；Linux 上通常是 /usr/bin/soffice）`,
    );
  }

  const pid = managedPid();
  for (const svc of [...services, { name: "个人档后端", port: personalBackendPort }]) {
    const owner = portOwner(svc.port);
    if (!owner) line(OK, `端口 ${svc.port} 空闲`, svc.name);
    else if (pid && belongsToGroup(owner.pid, pid))
      line(OK, `端口 ${svc.port} 由本 CRM 使用`, svc.name);
    else if (svc.port === personalBackendPort)
      line(WARN, `端口 ${svc.port} 被占用`, `${owner.cmd} pid ${owner.pid}（个人档在运行）`);
    else line(FAIL, `端口 ${svc.port} 被其他进程占用`, `${owner.cmd} pid ${owner.pid}`);
  }

  console.log(failures ? color.r(`\n${failures} 项未通过。\n`) : color.g("\n全部前置条件满足。\n"));
  return failures === 0;
}

// ---------- status：运行状态 ----------
async function status({ json = false } = {}) {
  const env = effectiveEnv();
  const pid = managedPid();
  const db = await checkMysql(env);
  const rows = [];
  for (const svc of services) {
    const owner = portOwner(svc.port);
    const row = {
      ...svc,
      up: Boolean(owner),
      pid: owner?.pid,
      managed: Boolean(owner && pid && belongsToGroup(owner.pid, pid)),
    };
    if (svc.health && owner) row.healthData = await fetchJson(svc.health);
    rows.push(row);
  }
  const appHealth = await fetchJson(`${appUrl}/api/health`);
  // 默认 SQLite 档也算健康；只有 CPU 显式声明 mysql 时才要求 store === "mysql"。
  const expectedStore = env.CRM_STORE === "mysql" ? "mysql" : null;
  const healthy = Boolean(appHealth?.ok && (!expectedStore || appHealth.store === expectedStore));

  if (json) {
    console.log(
      JSON.stringify({ healthy, launcherPid: pid, mysql: db, services: rows, appHealth }, null, 2),
    );
    return healthy;
  }

  console.log(color.b("\nGoodJob CRM 运行状态\n"));
  console.log(
    `  ${db.ok ? OK : color.d(WARN)} MySQL ${db.ok ? `${db.db} (${db.version})` : color.d(db.error)}`,
  );
  for (const r of rows) {
    const tag = r.up ? (r.managed ? color.d("本控制台启动") : color.y("其他方式启动")) : "";
    let extra = "";
    if (r.health && r.up)
      extra = r.healthData?.ok ? ` store=${r.healthData.store}` : color.r(" 健康检查失败");
    console.log(
      `  ${r.up ? OK : FAIL} ${r.name.padEnd(16)} :${r.port}${r.up ? ` pid ${r.pid}` : color.d(" 未运行")}${extra} ${tag}`,
    );
  }
  console.log(`\n  服务组 PID：${pid ?? color.d("无（未由控制台/桌面启动器启动）")}`);
  console.log(`  整体：${healthy ? color.g(`健康 ${appUrl}`) : color.r("不可用")}\n`);
  return healthy;
}

// ---------- MySQL 启停（Docker 容器） ----------
function docker(args, options = {}) {
  return spawnSync("docker", args, { encoding: "utf8", ...options });
}

function containerState() {
  const r = docker(["inspect", "-f", "{{.State.Running}}", MYSQL_CONTAINER]);
  if (r.status !== 0) return "missing";
  return r.stdout.trim() === "true" ? "running" : "stopped";
}

function waitForMysqlReady(seconds = 90) {
  return waitFor(async () => {
    const r = docker([
      "exec",
      MYSQL_CONTAINER,
      "mysqladmin",
      "ping",
      "-h",
      "127.0.0.1",
      "-uroot",
      `-p${MYSQL_ROOT_PASSWORD}`,
      "--silent",
    ]);
    return r.status === 0;
  }, seconds);
}

async function mysqlStart() {
  const d = docker(["version", "--format", "{{.Server.Version}}"]);
  if (d.status !== 0) {
    console.log(
      `${FAIL} 未检测到 Docker，请先安装并启动 Docker（https://docs.docker.com/engine/install/）`,
    );
    return false;
  }

  const state = containerState();
  if (state === "running") {
    console.log(`${OK} MySQL 容器 ${MYSQL_CONTAINER} 已在运行（127.0.0.1:${MYSQL_HOST_PORT}）`);
    return true;
  }
  if (state === "stopped") {
    console.log(`启动已有容器 ${MYSQL_CONTAINER}...`);
    if (docker(["start", MYSQL_CONTAINER], { stdio: "inherit" }).status !== 0) return false;
  } else {
    console.log(`创建 MySQL 容器 ${MYSQL_CONTAINER}（镜像 ${MYSQL_IMAGE}）...`);
    const run = docker(
      [
        "run",
        "-d",
        "--name",
        MYSQL_CONTAINER,
        "-p",
        `${MYSQL_HOST_PORT}:3306`,
        "-e",
        `MYSQL_ROOT_PASSWORD=${MYSQL_ROOT_PASSWORD}`,
        "-e",
        `MYSQL_DATABASE=${MYSQL_DATABASE}`,
        "-e",
        `MYSQL_USER=${MYSQL_USER}`,
        "-e",
        `MYSQL_PASSWORD=${MYSQL_PASSWORD}`,
        MYSQL_IMAGE,
        // 开发用：开启原生密码认证、统一 utf8mb4、关闭 binlog（本项目要求 binlog 关闭）
        "--mysql-native-password=ON",
        "--character-set-server=utf8mb4",
        "--collation-server=utf8mb4_unicode_ci",
        "--disable-log-bin",
      ],
      { stdio: "inherit" },
    );
    if (run.status !== 0) return false;
  }

  console.log("等待 MySQL 就绪...");
  if (!(await waitForMysqlReady(90))) {
    console.log(`${FAIL} MySQL 90 秒内未就绪，运行 docker logs ${MYSQL_CONTAINER} 查看原因`);
    return false;
  }
  console.log(`${OK} MySQL 已就绪：${defaultDatabaseUrl.replace(/:[^:@/]+@/u, ":****@")}`);
  return true;
}

function mysqlStop() {
  const state = containerState();
  if (state === "missing") {
    console.log(`${OK} 未找到容器 ${MYSQL_CONTAINER}，无需停止。`);
    return true;
  }
  if (state === "stopped") {
    console.log(`${OK} MySQL 容器 ${MYSQL_CONTAINER} 已停止。`);
    return true;
  }
  console.log(`停止 MySQL 容器 ${MYSQL_CONTAINER}...`);
  if (docker(["stop", MYSQL_CONTAINER], { stdio: "inherit" }).status !== 0) return false;
  console.log(`${OK} 已停止（数据仍在容器内，容器名保留，下次 pnpm dev:mysql 会复用）。`);
  return true;
}

async function waitFor(check, seconds) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(1000);
  }
  return false;
}

// ---------- start / stop ----------
async function start({ open: _open = true } = {}) {
  const env = effectiveEnv();
  const useMysql = env.CRM_STORE === "mysql";
  const existing = await fetchJson(`${appUrl}/api/health`);
  if (existing?.ok && existing.store === (useMysql ? "mysql" : "sqlite")) {
    console.log(`${OK} CRM 已在运行且健康：${appUrl}`);
    return true;
  }
  if (managedPid()) {
    console.log(
      `${WARN} 服务组 (pid ${readPid()}) 已在运行但还不健康。用 status 查看，或先 stop。`,
    );
    return false;
  }

  if (useMysql) {
    let db = await checkMysql(env);
    if (!db.ok) {
      console.log(
        `${WARN} MySQL 未运行（${db.target.host}:${db.target.port}），尝试启动 Docker 容器...`,
      );
      if (!(await mysqlStart())) return false;
      db = await checkMysql(env);
    }
    if (!db.ok) {
      console.log(`${FAIL} MySQL 不可用：${db.error}`);
      return false;
    }
    console.log(`${OK} MySQL 正常：${db.db}`);
  } else {
    console.log(`${OK} 使用 SQLite 持久化（packages/backend/.data/goodjob.sqlite）`);
  }

  for (const svc of services) {
    const owner = portOwner(svc.port);
    if (owner) {
      console.log(
        `${FAIL} 端口 ${svc.port}（${svc.name}）已被 ${owner.cmd} pid ${owner.pid} 占用，不会自动结束它。`,
      );
      return false;
    }
  }

  mkdirSync(resolve(stateDir, "logs"), { recursive: true });
  const fd = openSync(logFile, "a");
  writeFileSync(
    fd,
    `\n===== ${new Date().toISOString()} crm-control start (${useMysql ? "mysql" : "sqlite"}) =====\n`,
  );
  const child = spawn("pnpm", ["run", useMysql ? "app:dev:mysql" : "app:dev"], {
    cwd: projectRoot,
    env: { ...process.env, GOODJOB_DESKTOP_LAUNCHER: "goodjob-crm-control", FORCE_COLOR: "0" },
    detached: !IS_WINDOWS, // POSIX 新进程组，pgid === child.pid；Windows 改用 taskkill /T 结束进程树
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  writeFileSync(pidFile, `${child.pid}\n`);
  child.unref();
  console.log(`正在启动服务组 pid ${child.pid}，日志：${logFile}`);

  const ok = await waitFor(async () => {
    if (!alive(child.pid)) return true;
    const h = await fetchJson(`${appUrl}/api/health`, 2000);
    return Boolean(h?.ok && h.store === (useMysql ? "mysql" : "sqlite"));
  }, 120);
  if (!alive(child.pid)) {
    console.log(`${FAIL} 服务组已退出，最近日志：`);
    tail(40);
    rmSync(pidFile, { force: true });
    return false;
  }
  if (!ok) {
    console.log(`${WARN} 120 秒内健康检查未通过，服务仍在后台运行，请看日志。`);
    return false;
  }
  console.log(`${OK} CRM 健康检查通过：${appUrl}`);
  return true;
}

async function stop() {
  const pid = managedPid();
  if (!pid) {
    const others = services.map((s) => ({ ...s, owner: portOwner(s.port) })).filter((s) => s.owner);
    if (others.length) {
      console.log(
        `${WARN} 没有由控制台/桌面启动器启动的服务组。以下端口由其他方式启动，不会结束：`,
      );
      for (const s of others) console.log(`    :${s.port} ${s.owner.cmd} pid ${s.owner.pid}`);
    } else {
      console.log(`${OK} CRM 未在运行。`);
    }
    return true;
  }
  console.log(`正在停止服务组 pid ${pid}...`);
  // POSIX 用负 PID 结束整个进程组；Windows 没有进程组，用 taskkill /T 结束进程树。
  const killTree = (signal) => {
    if (IS_WINDOWS) {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8" });
    } else {
      try {
        process.kill(-pid, signal);
      } catch {
        /* 已退出 */
      }
    }
  };
  killTree("SIGTERM");
  const gone = await waitFor(() => groupPids(pid).length === 0, 15);
  if (!gone) {
    console.log(`${WARN} 15 秒内未退出，强制结束服务组。`);
    killTree("SIGKILL");
    await sleep(1000);
  }
  // 桌面启动器的 Python 进程会自己清理 PID 文件；这里兜底。
  if (readPid() === pid) rmSync(pidFile, { force: true });
  console.log(`${OK} 已停止。`);
  return true;
}

function tail(lines = 80) {
  if (!existsSync(logFile)) {
    console.log("暂无日志。");
    return;
  }
  const size = statSync(logFile).size;
  const fd = openSync(logFile, "r");
  const length = Math.min(size, 256 * 1024);
  const buf = Buffer.alloc(length);
  readSync(fd, buf, 0, length, size - length);
  closeSync(fd);
  console.log(buf.toString("utf8").split("\n").slice(-lines).join("\n"));
}

// ---------- 入口 ----------
const [command = "status", arg] = process.argv.slice(2);
const flags = new Set(process.argv.slice(2));
const commands = {
  doctor: () => doctor(),
  status: () => status({ json: flags.has("--json") }),
  start: () => start(),
  stop: () => stop(),
  restart: async () => (await stop()) && start(),
  logs: () => {
    tail(Number(arg) || 80);
    return true;
  },
  "mysql-start": () => mysqlStart(),
  "mysql-stop": () => mysqlStop(),
};
if (!commands[command]) {
  console.log(
    "用法：node scripts/crm-control.mjs <doctor|status|start|stop|restart|logs|mysql-start|mysql-stop> [--json]",
  );
  process.exit(2);
}
process.exitCode = (await commands[command]()) ? 0 : 1;
