// WhatsApp 本地链路自检：代理端口、CRM 前端、代理到 GitHub 的出口、关键环境变量。
// 用 Node 实现，macOS / Linux / Windows 共用同一个脚本文件。
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROXY_HOST = "127.0.0.1";
const PROXY_PORT = 7897;
const CRM_PORT = 5188;

/** TCP 端口是否可连接 */
function canConnect(host, port, timeout = 3000) {
  return new Promise((resolveResult) => {
    const socket = connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolveResult(ok);
    };
    socket.setTimeout(timeout);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** 通过 HTTP 代理的 CONNECT 隧道访问目标，验证代理出口可用 */
function canTunnelThroughProxy(proxyHost, proxyPort, targetHost, targetPort, timeout = 5000) {
  return new Promise((resolveResult) => {
    const socket = connect({ host: proxyHost, port: proxyPort });
    let buffer = "";
    const finish = (ok) => {
      socket.destroy();
      resolveResult(ok);
    };
    socket.setTimeout(timeout);
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("connect", () => {
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`,
      );
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (!buffer.includes("\r\n")) return;
      finish(/^HTTP\/1\.[01] 200/u.test(buffer));
    });
  });
}

/** 端口占用进程信息，lsof 不存在时跳过（Windows 无 lsof） */
function portOwner(port) {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

const proxyReachable = await canConnect(PROXY_HOST, PROXY_PORT);
console.log("========== [1] 检测 7897 代理端口 ==========");
console.log(
  proxyReachable
    ? "✅ 代理 127.0.0.1:7897 连通正常"
    : "❌ 代理 127.0.0.1:7897 无法访问！Baileys 会卡在 connecting",
);

console.log("\n========== [2] 检测 CRM 5188 服务 ==========");
const crmReachable = await canConnect(PROXY_HOST, CRM_PORT);
console.log(crmReachable ? "✅ CRM 5188 服务正常可访问" : "❌ CRM 5188 服务未启动");

console.log("\n========== [3] 检测 raw.githubusercontent.com（走代理） ==========");
const githubReachable =
  proxyReachable &&
  (await canTunnelThroughProxy(PROXY_HOST, PROXY_PORT, "raw.githubusercontent.com", 443));
console.log(
  githubReachable
    ? "✅ 通过代理访问 raw.githubusercontent.com 正常"
    : "❌ 代理无法连通 raw.githubusercontent.com，Baileys 拉取版本会失败",
);

console.log("\n========== [4] 读取 .env.development.local 关键配置 ==========");
const envPath = resolve(PROJECT_ROOT, ".env.development.local");
if (existsSync(envPath)) {
  const keys = /^(WHATSAPP_OFFICIAL_ONLY|WHATSAPP_ENABLE_WEB_SCAN|BAILEYS_PROXY_URL)=/u;
  const lines = readFileSync(envPath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => keys.test(line));
  console.log(
    lines.length
      ? lines.join("\n")
      : "未配置 WHATSAPP_OFFICIAL_ONLY / WHATSAPP_ENABLE_WEB_SCAN / BAILEYS_PROXY_URL",
  );
} else {
  console.log(`⚠️ 未找到 ${envPath}`);
}

console.log("\n========== [5] 端口占用快速检查 ==========");
for (const port of [PROXY_PORT, CRM_PORT]) {
  const owner = portOwner(port);
  console.log(`${port} 端口占用：`);
  console.log(owner || `无进程占用${port}`);
}

console.log("\n========== 自检完成 ==========");
