// Windows 便携包打包 / 校验 / 签名镜像逻辑，由 build/win/build.ps1 用脚本自带的独立 Node 执行。
// 只放 Windows 专有的步骤；通用能力见 build/common.mjs 与 build/archive.mjs。
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, sign } from "node:crypto";
import { existsSync } from "node:fs";
import {
  CACHE_ROOT,
  DIST_DIR,
  NPM_BIN,
  PROJECT_ROOT,
  copyTree,
  downloadCached,
  ensureDir,
  fail,
  findSymlinks,
  log,
  positionalArgs,
  pruneAppLeftovers,
  pruneDistTests,
  pruneNodeModules,
  removeTree,
  resolveWorkspacePackage,
  run,
  sha256File,
  walkEntries,
  writeSha256Manifest,
} from "../common.mjs";
import { createZipWithRoot, extractZipFile, requireSingleTopLevelDir } from "../archive.mjs";
import { buildWorkspace } from "../build.mjs";

const BUILD_ROOT = path.join(PROJECT_ROOT, ".build", "win");
const PAYLOAD_DIR = path.join(PROJECT_ROOT, "build", "win", "payload");

const NODE_VERSION = process.env.GOODJOB_NODE_VERSION || "v22.23.2";
const NODE_ARCHIVE = `node-${NODE_VERSION}-win-x64.zip`;
const NODE_SHA256 = "1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97";
const MARIADB_VERSION = "11.4.12";
const MARIADB_ARCHIVE = `mariadb-${MARIADB_VERSION}-winx64.zip`;
const MARIADB_SHA256 = "4db7f8003d4a64ac8042b771c6d34ed04c7ffae8cf52775275b72f2bd4dd17a9";

const README_FIRST = `GoodJob CRM Windows x64 便携版

1. 完整解压 ZIP，不要直接在压缩包内双击。
2. 双击 START-GOODJOB.cmd。首次启动会初始化包内 MariaDB，大约需要 1-3 分钟。
3. Node.js 与 MariaDB 均在包内，不安装系统服务，也不会修改电脑现有 Node/MySQL。
4. 业务数据、上传、日志和备份位于：%LOCALAPPDATA%\\GoodJobCRM
5. 首次账号位于：%LOCALAPPDATA%\\GoodJobCRM\\config\\首次登录账号.txt
6. 正常退出请双击 STOP-GOODJOB.cmd。故障时运行 DIAGNOSE-GOODJOB.cmd。
7. 更新源在 CRM 系统设置中配置；一键更新强制先备份数据库，失败不会覆盖旧版本。

支持：Windows 10 1809+ / Windows 11，x64。
`;

// ── 任务一：构建 Windows x64 便携包（只组装目录，不打包 ZIP）─────────────
async function packagePortable(versionArgument) {
  const productConfig = JSON.parse(
    await fs.readFile(path.join(PROJECT_ROOT, "packages", "frontend", "package.json"), "utf8"),
  );
  const VERSION = versionArgument || productConfig.version;
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$/u.test(VERSION)) {
    fail(`版本号格式无效：${VERSION}`);
  }
  if (!existsSync(PAYLOAD_DIR)) fail(`未找到 Windows 载荷目录：${PAYLOAD_DIR}`);

  const PACKAGE_ROOT = path.join(BUILD_ROOT, `GoodJob-CRM-Windows-v${VERSION}`);
  const APP_ROOT = path.join(PACKAGE_ROOT, "app");
  const RUNTIME_ROOT = path.join(PACKAGE_ROOT, "runtime");

  log("1/8 构建 CRM 与 Communication");
  await buildWorkspace();

  log("2/8 创建最小生产依赖树");
  await removeTree(BUILD_ROOT);
  await Promise.all([
    ensureDir(APP_ROOT),
    ensureDir(RUNTIME_ROOT),
    ensureDir(DIST_DIR),
    ensureDir(CACHE_ROOT),
  ]);
  const stagingDeps = path.join(BUILD_ROOT, "production-dependencies");
  await ensureDir(stagingDeps);

  const backendPackage = JSON.parse(
    await fs.readFile(path.join(PROJECT_ROOT, "packages", "backend", "package.json"), "utf8"),
  );
  const communicationPackage = JSON.parse(
    await fs.readFile(
      path.join(PROJECT_ROOT, "packages", "whatsapp-plugin", "package.json"),
      "utf8",
    ),
  );
  const communicationServerDependencies = { ...communicationPackage.dependencies };
  for (const name of [
    "@electric-sql/pglite",
    "@tanstack/react-query",
    "lucide-react",
    "pg",
    "react",
    "react-dom",
    "socket.io-client",
  ]) {
    delete communicationServerDependencies[name];
  }

  // npm 不认 workspace: 协议，因此把 workspace 包从依赖表里摘出来，
  // 安装完第三方依赖后再把它们的构建产物直接放进 node_modules。
  const runtimeDependencies = {
    ...backendPackage.dependencies,
    ...communicationServerDependencies,
  };
  const workspacePackages = new Map();
  for (const [name, spec] of Object.entries(runtimeDependencies)) {
    if (!String(spec).startsWith("workspace:")) continue;
    workspacePackages.set(name, await resolveWorkspacePackage(name));
    delete runtimeDependencies[name];
  }

  await fs.writeFile(
    path.join(stagingDeps, "package.json"),
    `${JSON.stringify(
      {
        name: "goodjob-windows-runtime-dependencies",
        version: "1.0.0",
        private: true,
        dependencies: runtimeDependencies,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  // 只有 npm 支持按目标平台安装原生依赖；pnpm 会按构建机平台解析。
  await run(
    NPM_BIN,
    [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--os=win32",
      "--cpu=x64",
      `--registry=${process.env.NPM_CONFIG_REGISTRY || "https://registry.npmmirror.com"}`,
    ],
    { cwd: stagingDeps, env: { PUPPETEER_SKIP_DOWNLOAD: "true" } },
  );

  // workspace 包只有构建产物是运行必需，按包名写入 node_modules。
  for (const [name, packageDir] of workspacePackages) {
    const target = path.join(stagingDeps, "node_modules", ...name.split("/"));
    await ensureDir(target);
    await fs.copyFile(path.join(packageDir, "package.json"), path.join(target, "package.json"));
    await copyTree(path.join(packageDir, "dist"), path.join(target, "dist"));
  }

  log("3/8 组装仅运行所需应用文件");
  await copyTree(
    path.join(PROJECT_ROOT, "packages", "backend", "dist"),
    path.join(APP_ROOT, "backend", "dist"),
  );
  await copyTree(
    path.join(PROJECT_ROOT, "packages", "frontend", "dist"),
    path.join(APP_ROOT, "frontend", "dist"),
  );
  await copyTree(
    path.join(PROJECT_ROOT, "packages", "whatsapp-plugin", "dist"),
    path.join(APP_ROOT, "communication", "dist"),
  );
  await copyTree(
    path.join(PROJECT_ROOT, "packages", "whatsapp-plugin", "dist-server"),
    path.join(APP_ROOT, "communication", "dist-server"),
  );
  await copyTree(path.join(stagingDeps, "node_modules"), path.join(APP_ROOT, "node_modules"));

  await pruneDistTests(path.join(APP_ROOT, "backend", "dist"));
  await pruneDistTests(path.join(APP_ROOT, "communication", "dist-server"));
  await fs.rm(
    path.join(
      APP_ROOT,
      "communication",
      "dist-server",
      "server",
      "scripts",
      "migrate-postgres-to-mysql.js",
    ),
    { force: true },
  );

  const resourcesDir = path.join(PROJECT_ROOT, "packages", "backend", "resources");
  if (existsSync(resourcesDir)) {
    await copyTree(resourcesDir, path.join(APP_ROOT, "backend", "resources"));
  }
  for (const file of ["LICENSE", "NOTICE", path.join("docs", "THIRD_PARTY_NOTICES.md")]) {
    await fs.copyFile(path.join(PROJECT_ROOT, file), path.join(APP_ROOT, path.basename(file)));
  }
  await fs.writeFile(
    path.join(APP_ROOT, "package.json"),
    `${JSON.stringify(
      {
        name: "goodjob-crm-windows-app",
        version: VERSION,
        platform: "win32",
        architecture: "x64",
        packageFormatVersion: 2,
        builtAt: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  log("4/8 清理 npm 文档、缓存与开发残留");
  await pruneNodeModules(path.join(APP_ROOT, "node_modules"));
  await pruneAppLeftovers(APP_ROOT);

  const appSymlinks = await findSymlinks(APP_ROOT);
  if (appSymlinks.length > 0) {
    fail(`应用包不能包含符号链接：\n${appSymlinks.slice(0, 10).join("\n")}`);
  }
  const nativeModules = (await walkEntries(path.join(APP_ROOT, "node_modules")))
    .filter((entry) => entry.dirent.isFile() && entry.dirent.name.endsWith(".node"))
    .filter((entry) => !entry.name.includes("win32-x64"))
    .map((entry) => entry.name);
  if (nativeModules.length > 0) {
    fail(`生产依赖树混入非 Windows x64 原生模块：\n${nativeModules.slice(0, 10).join("\n")}`);
  }

  log("5/8 下载并校验 Node.js Windows x64");
  const nodeCache = path.join(CACHE_ROOT, NODE_ARCHIVE);
  await downloadCached(
    `https://nodejs.org/dist/${NODE_VERSION}/${NODE_ARCHIVE}`,
    nodeCache,
    NODE_SHA256,
  );
  const nodeExtract = path.join(BUILD_ROOT, "node-extract");
  await extractZipFile(nodeCache, nodeExtract);
  await ensureDir(path.join(RUNTIME_ROOT, "node"));
  await fs.copyFile(
    path.join(nodeExtract, `node-${NODE_VERSION}-win-x64`, "node.exe"),
    path.join(RUNTIME_ROOT, "node", "node.exe"),
  );
  await fs.copyFile(
    path.join(nodeExtract, `node-${NODE_VERSION}-win-x64`, "LICENSE"),
    path.join(RUNTIME_ROOT, "node", "LICENSE"),
  );

  log("6/8 下载并校验 MariaDB Windows x64 便携版");
  const mariaCache = path.join(CACHE_ROOT, MARIADB_ARCHIVE);
  await downloadCached(
    `https://archive.mariadb.org/mariadb-${MARIADB_VERSION}/winx64-packages/${MARIADB_ARCHIVE}`,
    mariaCache,
    MARIADB_SHA256,
  );
  const mariaExtract = path.join(BUILD_ROOT, "mariadb-extract");
  await extractZipFile(mariaCache, mariaExtract);
  const mariaRoot = path.join(mariaExtract, `mariadb-${MARIADB_VERSION}-winx64`);
  await copyTree(mariaRoot, path.join(RUNTIME_ROOT, "mariadb"));
  await removeTree(path.join(RUNTIME_ROOT, "mariadb", "data"));
  await removeTree(path.join(RUNTIME_ROOT, "mariadb", "include"));
  await removeTree(path.join(RUNTIME_ROOT, "mariadb", "lib", "plugin", "debug"));
  await removeTree(path.join(RUNTIME_ROOT, "mariadb", "mysql-test"));

  const mariaEntries = await walkEntries(path.join(RUNTIME_ROOT, "mariadb"));
  for (const entry of mariaEntries) {
    if (entry.dirent.isFile() && /\.(pdb|lib)$/u.test(entry.dirent.name)) {
      await fs.rm(entry.full, { force: true });
    }
  }
  // bin 目录只保留运行必需的 exe 与 dll。
  const KEEP_BIN = new Set([
    "mariadbd.exe",
    "mariadb.exe",
    "mariadb-admin.exe",
    "mariadb-dump.exe",
    "mariadb-install-db.exe",
    "my_print_defaults.exe",
  ]);
  const binDir = path.join(RUNTIME_ROOT, "mariadb", "bin");
  for (const name of await fs.readdir(binDir)) {
    if (name.endsWith(".dll") || KEEP_BIN.has(name)) continue;
    await fs.rm(path.join(binDir, name), { force: true, recursive: true });
  }

  log("7/8 启动、停止、诊断与事务更新脚本已由 build.ps1 安装");

  const publicKeyPath =
    process.env.GOODJOB_UPDATE_PUBLIC_KEY || path.join(PAYLOAD_DIR, "update-public-key.pem");
  if (existsSync(publicKeyPath)) {
    await fs.copyFile(publicKeyPath, path.join(RUNTIME_ROOT, "update-public-key.pem"));
  } else {
    await fs.writeFile(
      path.join(RUNTIME_ROOT, "update-public-key.pem.example"),
      "正式发布前，请把 Ed25519 公钥 PEM 放到 runtime/update-public-key.pem。\n" +
        "构建时设置 GOODJOB_UPDATE_PUBLIC_KEY=/absolute/path/update-public-key.pem 可自动嵌入。\n",
      "utf8",
    );
  }

  await fs.writeFile(path.join(PACKAGE_ROOT, "README-FIRST.txt"), README_FIRST, "utf8");

  log("8/8 生成逐文件完整性清单并做黑名单审计");
  await writeSha256Manifest(APP_ROOT);

  const forbidden = (await walkEntries(APP_ROOT)).filter((entry) => {
    const name = entry.dirent.name;
    if (/^\.git/u.test(name) || /^\.svn/u.test(name)) return true;
    if (/^\.env/u.test(name)) return true;
    if (/\.(sql|log)$/u.test(name)) return true;
    return (
      entry.name.startsWith("backend/src/") ||
      entry.name.startsWith("frontend/src/") ||
      entry.name.startsWith("communication/src/")
    );
  });
  if (forbidden.length > 0) {
    fail(
      `包内出现禁止文件：\n${forbidden
        .slice(0, 10)
        .map((entry) => entry.name)
        .join("\n")}`,
    );
  }

  const required = [
    path.join(APP_ROOT, "backend", "dist", "server.js"),
    path.join(APP_ROOT, "backend", "dist", "migrate-mysql.js"),
    path.join(APP_ROOT, "frontend", "dist", "index.html"),
    path.join(APP_ROOT, "communication", "dist", "index.html"),
    path.join(APP_ROOT, "communication", "dist-server", "server", "index.js"),
    path.join(RUNTIME_ROOT, "node", "node.exe"),
    path.join(RUNTIME_ROOT, "mariadb", "bin", "mariadbd.exe"),
    path.join(RUNTIME_ROOT, "mariadb", "bin", "mariadb.exe"),
    path.join(RUNTIME_ROOT, "mariadb", "bin", "mariadb-dump.exe"),
  ];
  for (const file of required) {
    if (!existsSync(file)) fail(`包缺少 ${file}`);
  }

  // 启动器、runtime 内 ps1 与公钥由 build.ps1 在本任务退出后安装，
  // 因此 ZIP 打包放在 build.ps1 安装完成后的 archive 任务里。
  log(`目录已就绪：${PACKAGE_ROOT}`);
  log("下一步：build.ps1 安装启动器后调用 archive 生成 ZIP");
}

// ── 任务二：把已组装完成的便携包目录归档为 ZIP ──────────────────────────
// 由 build.ps1 在安装启动器之后调用，保证 ZIP 内含 .cmd 启动器与 runtime 脚本。
async function archivePortable(versionArgument) {
  if (!versionArgument) fail("缺少版本号：archive <版本号>");
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$/u.test(versionArgument)) {
    fail(`版本号格式无效：${versionArgument}`);
  }
  const PACKAGE_ROOT = path.join(BUILD_ROOT, `GoodJob-CRM-Windows-v${versionArgument}`);
  const OUTPUT_FILE = path.join(
    DIST_DIR,
    `GoodJob-CRM-v${versionArgument}-Windows-x64-Portable.zip`,
  );
  if (!existsSync(PACKAGE_ROOT)) fail(`找不到打包目录：${PACKAGE_ROOT}`);

  log("创建 Windows ZIP");
  await fs.rm(OUTPUT_FILE, { force: true });
  await fs.rm(`${OUTPUT_FILE}.sha256`, { force: true });
  await ensureDir(DIST_DIR);
  // ZIP 内需要保留 GoodJob-CRM-Windows-vX 顶层目录，因此以 PACKAGE_ROOT 为根打包。
  await createZipWithRoot(PACKAGE_ROOT, OUTPUT_FILE);
  const outputSha = createHash("sha256")
    .update(await fs.readFile(OUTPUT_FILE))
    .digest("hex");
  await fs.writeFile(
    `${OUTPUT_FILE}.sha256`,
    `${outputSha}  ${path.basename(OUTPUT_FILE)}\n`,
    "utf8",
  );
  const { size } = await fs.stat(OUTPUT_FILE);
  log(`完成：${OUTPUT_FILE}`);
  log(`体积：${(size / 1024 / 1024).toFixed(1)} MB`);
}

// ── 任务二：校验已构建的便携包结构 ──────────────────────────────────────
async function testPackage(archiveArgument) {
  if (!archiveArgument) fail("缺少便携包路径：-Archive <ZIP 路径>");
  const archive = path.resolve(archiveArgument);
  const stat = await fs.stat(archive).catch(() => null);
  if (!stat || !stat.isFile()) fail(`找不到便携包文件：${archive}`);

  await ensureDir(BUILD_ROOT);
  const temporary = await fs.mkdtemp(path.join(BUILD_ROOT, "goodjob-test-"));
  try {
    await extractZipFile(archive, temporary);
    const root = await requireSingleTopLevelDir(temporary);
    const app = path.join(root, "app");

    const required = [
      "START-GOODJOB.cmd",
      "STOP-GOODJOB.cmd",
      "DIAGNOSE-GOODJOB.cmd",
      "UPDATE-GOODJOB.cmd",
      "runtime/node/node.exe",
      "runtime/mariadb/bin/mariadbd.exe",
      "runtime/mariadb/bin/mariadb.exe",
      "runtime/mariadb/bin/mariadb-dump.exe",
      "runtime/update-public-key.pem",
      "app/backend/dist/server.js",
      "app/backend/dist/migrate-mysql.js",
      "app/frontend/dist/index.html",
      "app/communication/dist/index.html",
      "app/communication/dist-server/server/index.js",
    ];
    for (const item of required) {
      if (!existsSync(path.join(root, item))) fail(`便携包缺少：${item}`);
    }

    for (const item of [
      "app/node_modules/@electric-sql/pglite",
      "app/node_modules/pg",
      "app/communication/dist-server/server/scripts/migrate-postgres-to-mysql.js",
    ]) {
      if (existsSync(path.join(root, item))) fail(`Windows MySQL 包含非必要数据库组件：${item}`);
    }

    for (const binary of ["runtime/node/node.exe", "runtime/mariadb/bin/mariadbd.exe"]) {
      const handle = await fs.open(path.join(root, binary), "r");
      const magic = Buffer.alloc(2);
      try {
        await handle.read(magic, 0, 2, 0);
      } finally {
        await handle.close();
      }
      if (magic.toString("ascii") !== "MZ") fail(`${binary} 不是 Windows PE 文件`);
    }

    const manifestFile = path.join(app, "PACKAGE-MANIFEST.sha256");
    const expected = new Map();
    for (const line of (await fs.readFile(manifestFile, "utf8")).trim().split(/\r?\n/u)) {
      const match = /^([a-f0-9]{64}) {2}(.+)$/u.exec(line);
      if (!match) fail("PACKAGE-MANIFEST.sha256 格式错误");
      expected.set(match[2], match[1]);
    }
    const actualFiles = (await walkEntries(app))
      .filter((entry) => entry.dirent.isFile() && entry.full !== manifestFile)
      .map((entry) => entry.full);
    if (actualFiles.length !== expected.size) fail("应用文件数量与完整性清单不一致");
    for (const file of actualFiles) {
      const relative = path.relative(app, file).split(path.sep).join("/");
      const expectedHash = expected.get(relative);
      if (!expectedHash) fail(`完整性清单未登记文件：${relative}`);
      if ((await sha256File(file)) !== expectedHash) fail(`文件校验失败：${relative}`);
    }

    const forbidden = actualFiles.filter((file) => {
      const relative = path.relative(app, file).split(path.sep).join("/");
      return /(^|\/)(\.git|\.svn)(\/|$)|^(?:backend|frontend|communication)\/src\/|\.env(?:\.|$)|\.(?:sql|log|map|d\.ts|test\.js|spec\.js)$|(?:^|\/)[^/]+-test\.js$/iu.test(
        relative,
      );
    });
    if (forbidden.length) fail(`包内含禁止文件：${forbidden.slice(0, 5).join(", ")}`);

    const nativeModules = actualFiles.filter((file) => file.endsWith(".node"));
    if (nativeModules.some((file) => !file.includes("win32-x64")))
      fail("包含非 Windows x64 原生模块");

    const runtimeRoot = path.join(root, "runtime");
    let scripts = "";
    for (const entry of await walkEntries(runtimeRoot)) {
      if (entry.dirent.isFile() && /\.(?:ps1|psm1)$/u.test(entry.dirent.name)) {
        scripts += `\n${await fs.readFile(entry.full, "utf8")}`;
      }
    }
    for (const unsafe of [
      "taskkill /f /im node.exe",
      "admin123456",
      "goodjob_local",
      "GoodJobCRMDefaultSecretKey",
    ]) {
      if (scripts.includes(unsafe)) fail(`启动器仍包含危险降级值：${unsafe}`);
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          archive,
          files: actualFiles.length,
          nativeModules: nativeModules.length,
          bytes: stat.size,
        },
        null,
        2,
      ),
    );
  } finally {
    await removeTree(temporary);
  }
}

// ── 任务三：生成签名更新镜像 ────────────────────────────────────────────
async function buildUpdateMirror(version, mirrorArgument, assetBaseUrl = "") {
  if (!version || !mirrorArgument) {
    fail("用法：-Task mirror -Version <版本号> -MirrorDir <输出目录> [-AssetBaseUrl <资源前缀>]");
  }
  const portableZip = path.join(DIST_DIR, `GoodJob-CRM-v${version}-Windows-x64-Portable.zip`);
  if (!existsSync(portableZip)) fail(`找不到便携包：${portableZip}\n请先执行 -Task package`);

  const privateKeyPath = process.env.GOODJOB_UPDATE_PRIVATE_KEY || "";
  if (!privateKeyPath || !existsSync(privateKeyPath)) {
    fail("需要设置 GOODJOB_UPDATE_PRIVATE_KEY=/path/to/ed25519-private-key.pem");
  }

  const mirrorDir = path.resolve(mirrorArgument);
  await ensureDir(path.join(mirrorDir, "releases", version));
  const assetName = `goodjob-app-${version}-win-x64.zip`;
  const assetPath = path.join(mirrorDir, "releases", version, assetName);

  const tempRoot = path.join(BUILD_ROOT, "update-mirror");
  await removeTree(tempRoot);
  await ensureDir(tempRoot);
  try {
    await extractZipFile(portableZip, tempRoot);
    const topLevel = await requireSingleTopLevelDir(tempRoot);
    const appDir = path.join(topLevel, "app");
    if (!existsSync(appDir)) fail("便携包缺少 app 目录");
    await createZipWithRoot(appDir, assetPath, "app");

    const assetSha = await sha256File(assetPath);
    const { size: assetSize } = await fs.stat(assetPath);
    const prefix = assetBaseUrl ? `${assetBaseUrl.replace(/\/+$/u, "")}/` : "";
    const assetUrl = `${prefix}releases/${version}/${assetName}`;

    const manifest = {
      packageFormatVersion: 2,
      latestVersion: version,
      minimumVersion: "1.2.4",
      releases: {
        [version]: {
          date: new Date().toISOString().slice(0, 10),
          databaseCompatibility: "backward-compatible",
          windows: { url: assetUrl, size: assetSize, sha256: assetSha },
          changelog: "请填写本次更新内容",
          credits: "<p>GoodJob CRM 安全更新：数据库备份成功后才会切换版本。</p>",
        },
      },
    };
    const manifestPath = path.join(mirrorDir, "manifest.json");
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const signature = sign(
      null,
      await fs.readFile(manifestPath),
      await fs.readFile(privateKeyPath, "utf8"),
    );
    await fs.writeFile(
      path.join(mirrorDir, "manifest.sig"),
      `${signature.toString("base64")}\n`,
      "utf8",
    );

    log(`更新镜像已生成：${mirrorDir}`);
    log(`请发布 manifest.json、manifest.sig 和 releases/${version}/${assetName}`);
  } finally {
    await removeTree(tempRoot);
  }
}

async function main() {
  const [task = "package", ...rest] = positionalArgs();
  if (task === "package") return packagePortable(rest[0] || "");
  if (task === "archive") return archivePortable(rest[0] || "");
  if (task === "test") return testPackage(rest[0] || "");
  if (task === "mirror") return buildUpdateMirror(rest[0] || "", rest[1] || "", rest[2] || "");
  fail(`未知任务：${task}`);
}

try {
  await main();
} catch (error) {
  fail(error?.message || String(error));
}
