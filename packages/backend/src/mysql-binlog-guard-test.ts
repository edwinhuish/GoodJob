import { existsSync, readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertBinlogDisabled, readBinlogStatus } from "./mysql-binlog-guard.js";

// 本测试校验的是「仓库级部署配置」，不是包内代码。按 pnpm-workspace.yaml 向上定位仓库根，
// 避免写死 ../../../ 这样的层级（包目录再调整一次就会失效）。
function repositoryRoot(start: string): string {
  let current = start;
  for (;;) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error("未找到仓库根（pnpm-workspace.yaml）");
    current = parent;
  }
}

const repoRoot = repositoryRoot(dirname(fileURLToPath(import.meta.url)));

// mysql2 的 pool.query 返回 [rows, fields]
const fakePool = (logBin: unknown, version = "8.4.6") => ({
  calls: [] as string[],
  async query(sql: string) {
    this.calls.push(sql);
    return [[{ log_bin: logBin, version }], []];
  },
});

// 读取：兼容 0/1、"0"/"1"、"ON"/"OFF"
assert.equal((await readBinlogStatus(fakePool(0))).logBin, false);
assert.equal((await readBinlogStatus(fakePool("0"))).logBin, false);
assert.equal((await readBinlogStatus(fakePool("OFF"))).logBin, false);
assert.equal((await readBinlogStatus(fakePool(1))).logBin, true);
assert.equal((await readBinlogStatus(fakePool("1"))).logBin, true);
assert.equal((await readBinlogStatus(fakePool("ON"))).logBin, true);

// 关闭时：任何环境都直接通过，不打警告
for (const NODE_ENV of ["production", "development", "test"]) {
  const warnings: string[] = [];
  const status = await assertBinlogDisabled(fakePool(0), {
    env: { NODE_ENV },
    warn: (m) => warnings.push(m),
  });
  assert.equal(status.logBin, false);
  assert.equal(warnings.length, 0);
}

// 开启时：生产拒绝启动，错误信息带修复方法
await assert.rejects(
  assertBinlogDisabled(fakePool(1), { env: { NODE_ENV: "production" }, warn: () => undefined }),
  (error: unknown) =>
    error instanceof Error &&
    /binlog/.test(error.message) &&
    /--disable-log-bin/.test(error.message),
);

// 开启时：非生产只警告
for (const NODE_ENV of ["development", "test", undefined]) {
  const warnings: string[] = [];
  const status = await assertBinlogDisabled(fakePool("ON"), {
    env: { NODE_ENV },
    warn: (m) => warnings.push(m),
  });
  assert.equal(status.logBin, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skip-log-bin/);
}

// 查询失败（拿不到行）必须报错，不能静默当作关闭
await assert.rejects(
  readBinlogStatus({
    async query() {
      return [[], []];
    },
  }),
  /@@log_bin/,
);

// 部署配置必须显式关闭 binlog（防止有人删掉启动参数）
const compose = readFileSync(resolve(repoRoot, "deploy/docker/docker-compose.yml"), "utf8");
const mysqlService = compose.slice(compose.indexOf("  mysql:"), compose.indexOf("\n  postgres:"));
assert.match(
  mysqlService,
  /^\s+- --disable-log-bin\s*$/mu,
  "docker-compose.yml 的 mysql 服务必须带 --disable-log-bin",
);
assert.doesNotMatch(
  compose,
  /--log-bin(?!-)|log_bin\s*=\s*(1|ON)/iu,
  "docker-compose.yml 不允许开启 binlog",
);
const windowsStart = readFileSync(resolve(repoRoot, "build/win/payload/start-goodjob.ps1"), "utf8");
assert.match(windowsStart, /^skip-log-bin$/mu, "Windows 便携版 MariaDB 配置必须带 skip-log-bin");
const installScript = readFileSync(resolve(repoRoot, "deploy/install.sh"), "utf8");
assert.match(
  installScript,
  /^assert_mysql_binlog_disabled$/mu,
  "安装/升级脚本必须验收 binlog 已关闭",
);

console.log(JSON.stringify({ ok: true, checked: "mysql-binlog-guard" }, null, 2));
