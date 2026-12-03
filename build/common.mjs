// 发行打包公共工具：mac / win 构建脚本共用。
// 这里只放与打包目标平台无关的能力；平台差异留在 build/<平台>/ 各自的入口里。
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";

// 仓库根目录：本文件位于 build/，向上一级即根。
export const PROJECT_ROOT =
  process.env.GOODJOB_PROJECT_ROOT ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DIST_DIR = path.join(PROJECT_ROOT, "dist-packages");
export const CACHE_ROOT =
  process.env.GOODJOB_RUNTIME_CACHE || path.join(PROJECT_ROOT, ".runtime-cache");
export const NODE_BIN = process.env.GOODJOB_NODE_BIN || "node";
export const PNPM_BIN = process.env.GOODJOB_PNPM_BIN || "pnpm";
export const NPM_BIN = process.env.GOODJOB_NPM_BIN || "npm";

const COLOR_ENABLED = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code, text) => (COLOR_ENABLED ? `\u001b[${code}m${text}\u001b[0m` : text);

function log(message) {
  console.log(`${paint(32, "[BUILD]")} ${message}`);
}

function warn(message) {
  console.warn(`${paint(33, "[WARN]")} ${message}`);
}

function fail(message) {
  console.error(`${paint(31, "[ERROR]")} ${message}`);
  process.exit(1);
}

// 位置参数可能被 " -- " 分隔符污染，统一剔除。
function positionalArgs(argv = process.argv.slice(2)) {
  return argv.filter((argument) => argument !== "--");
}

// Windows 上 npm/npx/pnpm 是 .cmd，必须经 cmd.exe 启动；其余平台直接执行。
function spawnSpec(command, args) {
  if (process.platform === "win32" && /\.(cmd|bat)$/iu.test(command)) {
    const quote = (value) => (/[\s"]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value);
    return [
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", [command, ...args].map(quote).join(" ")],
    ];
  }
  return [command, args];
}

function run(command, args = [], options = {}) {
  const { cwd = PROJECT_ROOT, env = {}, allowFailure = false } = options;
  const [file, spawnArgs] = spawnSpec(command, args);
  return new Promise((resolve, reject) => {
    const child = spawn(file, spawnArgs, {
      cwd,
      env: { ...process.env, ...env },
      stdio: "inherit",
      shell: false,
    });
    child.on("error", (error) => {
      if (allowFailure) resolve({ code: 1, error });
      else reject(error);
    });
    child.on("close", (code) => {
      if (code === 0 || allowFailure) resolve({ code });
      else reject(new Error(`命令执行失败（退出码 ${code}）：${command} ${args.join(" ")}`));
    });
  });
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function removeTree(target) {
  await fs.rm(target, { recursive: true, force: true });
}

// 把 source 的内容合并复制到 destination（与 rsync -a src/ dst/ 语义一致）。
async function copyTree(source, destination) {
  await ensureDir(destination);
  await fs.cp(source, destination, { recursive: true, dereference: false });
}

// 递归列出目录下所有条目（含符号链接，不跟随）。
async function walkEntries(root) {
  const result = [];
  const visit = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      result.push({
        full,
        name: path.relative(root, full).split(path.sep).join("/"),
        dirent: entry,
      });
      if (entry.isDirectory()) await visit(full);
    }
  };
  await visit(root);
  return result;
}

async function sha256File(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

// 按 shasum -a 256 的格式（两个空格分隔）生成逐文件清单。
async function writeSha256Manifest(root, manifestName = "PACKAGE-MANIFEST.sha256") {
  const entries = await walkEntries(root);
  const files = entries
    .filter((entry) => entry.dirent.isFile() && entry.name !== manifestName)
    .map((entry) => entry.name)
    .sort();
  const lines = [];
  for (const relative of files) {
    lines.push(`${await sha256File(path.join(root, relative))}  ${relative}`);
  }
  const content = `${lines.join("\n")}\n`;
  await fs.writeFile(path.join(root, manifestName), content, "utf8");
  return content;
}

// 目录中只要出现符号链接就返回列表，供打包前断言。
async function findSymlinks(root) {
  const entries = await walkEntries(root);
  return entries.filter((entry) => entry.dirent.isSymbolicLink()).map((entry) => entry.name);
}

async function downloadCached(url, targetFile, expectedSha) {
  await ensureDir(path.dirname(targetFile));
  if (existsSync(targetFile) && (await sha256File(targetFile)) === expectedSha) return;
  await fs.rm(targetFile, { force: true });
  log(`  下载 ${path.basename(targetFile)}...`);
  const response = await fetch(url);
  if (!response.ok) fail(`下载失败（HTTP ${response.status}）：${url}`);
  await fs.writeFile(targetFile, Buffer.from(await response.arrayBuffer()));
  const actual = await sha256File(targetFile);
  if (actual !== expectedSha) {
    await fs.rm(targetFile, { force: true });
    fail(`SHA256 不匹配：${targetFile}\n  期望 ${expectedSha}\n  实际 ${actual}`);
  }
}

// 需要剔除的目录名（测试、文档、示例等发布无关内容）。
const STRIPPED_DIR_NAMES = new Set([
  "test",
  "tests",
  "__tests__",
  "docs",
  "examples",
  "coverage",
  ".github",
]);
// 需要剔除的文件名后缀/精确名。
const STRIPPED_FILE_PATTERNS = [
  /\.map$/u,
  /\.d\.ts$/u,
  /\.md$/u,
  /^\.npmignore$/u,
  /^\.travis\.yml$/u,
  /^appveyor\.yml$/u,
  /^azure-pipelines\.yml$/u,
  /^\.git/u,
  /^\.env/u,
  /\.test\.js$/u,
  /\.spec\.js$/u,
  /^test\.js$/u,
  /-test\.js$/u,
  /\.ts$/u,
  /\.pdb$/u,
  /\.lib$/u,
];
const NATIVE_MODULE_PLATFORM_DIRS = [/^darwin-/u, /^linux-/u, /^win32-arm64$/u];

// 许可证与归属声明必须随产物分发，即使位于 docs/ 或被 .md 规则命中也不能剔除。
const LICENSE_FILE_PATTERN = /^(licen[cs]e|notice|copying|unlicense|authors)([-._].*)?$/iu;

// 判断目录内（不递归）是否存在许可证文件。
async function hasLicenseFile(dir) {
  const names = await fs.readdir(dir).catch(() => []);
  return names.some((name) => LICENSE_FILE_PATTERN.test(name));
}

// 递归删除 node_modules 中的文档、测试、类型声明与跨平台原生模块。
async function pruneNodeModules(nodeModulesDir) {
  const entries = await walkEntries(nodeModulesDir);
  for (const entry of entries) {
    if (!existsSync(entry.full)) continue;
    if (entry.dirent.isDirectory()) {
      if (entry.dirent.name === ".bin") {
        await removeTree(entry.full);
        continue;
      }
      if (STRIPPED_DIR_NAMES.has(entry.dirent.name)) {
        // 文档目录里只保留许可证文件（部分包把 LICENSE 放在 docs/ 下），其余受管目录整棵删除。
        if (entry.dirent.name !== "docs" || !(await hasLicenseFile(entry.full))) {
          await removeTree(entry.full);
        }
        continue;
      }
      if (NATIVE_MODULE_PLATFORM_DIRS.some((pattern) => pattern.test(entry.dirent.name))) {
        await removeTree(entry.full);
      }
      continue;
    }
    if (
      entry.dirent.isFile() &&
      !LICENSE_FILE_PATTERN.test(entry.dirent.name) &&
      STRIPPED_FILE_PATTERNS.some((pattern) => pattern.test(entry.dirent.name))
    ) {
      await fs.rm(entry.full, { force: true });
    }
  }
  // 清理因此产生的空目录（自底向上，多轮直到稳定）。
  for (let round = 0; round < 40; round += 1) {
    const all = await walkEntries(nodeModulesDir);
    const dirs = all.filter((entry) => entry.dirent.isDirectory()).reverse();
    let removed = 0;
    for (const dir of dirs) {
      const children = await fs.readdir(dir.full).catch(() => []);
      if (children.length === 0) {
        await fs.rmdir(dir.full).catch(() => undefined);
        removed += 1;
      }
    }
    if (removed === 0) break;
  }
}

// 生成 dist 侧测试产物剔除。
async function pruneDistTests(rootDir) {
  const entries = await walkEntries(rootDir);
  for (const entry of entries) {
    if (!entry.dirent.isFile()) continue;
    if (/\.(test|spec)\.js$/u.test(entry.dirent.name) || /-test\.js$/u.test(entry.dirent.name)) {
      await fs.rm(entry.full, { force: true });
    }
  }
}

// 清理应用包整体残留：源码映射、类型声明与 macOS 目录垃圾文件。
// node_modules 已由 pruneNodeModules 处理，这里跳过，避免重复遍历大目录。
async function pruneAppLeftovers(rootDir) {
  const entries = await walkEntries(rootDir);
  for (const entry of entries) {
    if (entry.name.startsWith("node_modules/")) continue;
    if (!entry.dirent.isFile()) continue;
    if (/\.(map|d\.ts)$/u.test(entry.dirent.name) || entry.dirent.name === ".DS_Store") {
      await fs.rm(entry.full, { force: true });
    }
  }
}

// 按包名在 packages/ 下定位 workspace 包目录（目录名不一定等于包名）。
async function resolveWorkspacePackage(name) {
  const packagesRoot = path.join(PROJECT_ROOT, "packages");
  for (const entry of await fs.readdir(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(packagesRoot, entry.name);
    const manifest = path.join(candidate, "package.json");
    if (!existsSync(manifest)) continue;
    const meta = JSON.parse(await fs.readFile(manifest, "utf8"));
    if (meta.name === name) return candidate;
  }
  fail(`未找到 workspace 包 ${name} 的源码目录`);
}

export {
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
  spawnSpec,
  walkEntries,
  warn,
  writeSha256Manifest,
};
