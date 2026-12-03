// 安装文档预览依赖 LibreOffice。
//
// 用法：pnpm run deps:install-libreoffice
//       pnpm run deps:install-libreoffice -- --msi <LibreOffice MSI 路径>
//       pnpm run deps:install-libreoffice -- --with-pdf-tools
//
// 为什么需要它：Word/Excel/PPT（含 WPS 存出的 .docx/.xlsx/.pptx）浏览器打不开，
// 必须由服务端先转成 PDF。macOS 自带的 qlmanage/sips 只能出缩略图，不能出多页 PDF，
// 所以 Office 预览这条路绕不开 LibreOffice。
//
// 跨平台说明：同一份脚本同时支持 macOS / Windows / Linux，按 process.platform 分派。
//   - macOS：从 Homebrew 缓存取 dmg，挂载后复制到 ~/Applications（不需要 sudo）
//   - Windows：优先用离线 MSI 做「管理员安装」（解包到用户目录，不需要管理员权限），
//              否则回退 winget。探测一律只认 soffice.com —— soffice.exe 是 GUI 入口，
//              命令行调用会立刻返回 0，转换还在后台跑，服务端会误判失败。
//   - Linux：调用发行版包管理器安装（不同发行版命令无法统一，按可用性探测）

import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { fail, log, positionalArgs, run, warn } from "./lib/build-helpers.mjs";

const HOME = os.homedir();
const MAC_SOFFICE = path.join(
  HOME,
  "Applications",
  "LibreOffice.app",
  "Contents",
  "MacOS",
  "soffice",
);

// Windows 上 LibreOffice 的可执行文件候选路径，顺序与安装方式对应。
function windowsSofficeCandidates() {
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
  return [
    path.join(programFiles, "LibreOffice", "program", "soffice.com"),
    path.join(programFilesX86, "LibreOffice", "program", "soffice.com"),
    path.join(localAppData, "Programs", "LibreOffice", "program", "soffice.com"),
  ];
}

// 解析脚本参数：--msi <path> / --with-pdf-tools / --help。
function parseOptions() {
  const args = positionalArgs();
  let msiPath = "";
  let withPdfTools = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--help" || args[index] === "-h") {
      log(
        "用法：pnpm run deps:install-libreoffice [-- --msi <MSI 路径>] [--with-pdf-tools]\n" +
          "  --msi <路径>       Windows 离线安装：解包到用户目录，不需要管理员\n" +
          "  --with-pdf-tools   Windows 额外安装 Poppler 与 ImageMagick",
      );
      process.exit(0);
    }
    if (args[index] === "--msi") {
      msiPath = args[index + 1] || "";
      index += 1;
    } else if (args[index] === "--with-pdf-tools") {
      withPdfTools = true;
    }
  }
  return { msiPath, withPdfTools };
}

async function macInstall() {
  if (existsSync(MAC_SOFFICE)) {
    log(`已检测到 LibreOffice：${MAC_SOFFICE}`);
    return;
  }

  const brewProbe = await run("brew", ["--version"], { allowFailure: true });
  if (brewProbe.code !== 0) {
    fail(
      "未找到 Homebrew。请手动下载 LibreOffice 并放到 ~/Applications。\n" +
        "下载地址：https://www.libreoffice.org/download/download/",
    );
  }

  log("下载 LibreOffice 安装包（约 285MB，只下载不安装，无需密码）");
  const fetched = await run("brew", ["fetch", "--cask", "libreoffice"], { allowFailure: true });
  if (fetched.code !== 0) {
    fail(
      "下载失败。可手动下载 dmg 后执行：\n" +
        "  hdiutil attach <dmg> && cp -R /Volumes/LibreOffice/LibreOffice.app ~/Applications/",
    );
  }

  const cacheDir = path.join(HOME, "Library", "Caches", "Homebrew", "downloads");
  const dmg = (await fs.readdir(cacheDir).catch(() => [])).find(
    (name) => name.includes("LibreOffice") && name.endsWith(".dmg"),
  );
  if (!dmg) fail("没有在 Homebrew 缓存里找到 dmg，请手动安装。");

  const dmgPath = path.join(cacheDir, dmg);
  log(`挂载 ${dmgPath}`);
  const attach = await run("hdiutil", ["attach", dmgPath, "-nobrowse", "-readonly"], {
    capture: true,
  });
  const mountLine = attach.stdout.split("\n").find((line) => line.includes("/Volumes/"));
  const mount = mountLine?.slice(mountLine.indexOf("/Volumes/")).trim();
  if (!mount) fail("挂载失败。");

  log("复制到 ~/Applications");
  await fs.mkdir(path.join(HOME, "Applications"), { recursive: true });
  await fs.rm(path.join(HOME, "Applications", "LibreOffice.app"), { recursive: true, force: true });
  const copied = await run(
    "cp",
    ["-R", path.join(mount, "LibreOffice.app"), path.join(HOME, "Applications")],
    {
      allowFailure: true,
    },
  );
  await run("hdiutil", ["detach", mount, "-quiet"], { allowFailure: true });
  if (copied.code !== 0) fail("复制失败。");

  if (!existsSync(MAC_SOFFICE)) fail("安装后仍找不到 soffice，请检查。");
  log(`完成：${MAC_SOFFICE}`);
  log(
    "中文字体由 packages/backend/resources/fontconfig/fonts.conf 提供，后端会自动注入，无需额外配置。",
  );
}

async function windowsInstall({ msiPath, withPdfTools }) {
  const existing = windowsSofficeCandidates().find((candidate) => existsSync(candidate));
  if (existing) {
    log(`已检测到 LibreOffice：${existing}`);
    return;
  }

  if (msiPath) {
    if (!existsSync(msiPath)) fail(`没有找到 MSI：${msiPath}`);
    // /a = administrative install：只解包、不写注册表、不要求管理员，
    // 效果等价于 macOS 上「把 .app 拖进 ~/Applications」。
    const target = path.join(
      process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"),
      "Programs",
      "LibreOffice",
    );
    log(`解包到用户目录（无需管理员）：${target}`);
    const result = await run("msiexec.exe", ["/a", msiPath, "/qb", `TARGETDIR=${target}`], {
      allowFailure: true,
    });
    if (result.code !== 0) fail(`msiexec 退出码 ${result.code}`);
  } else {
    const wingetProbe = await run("winget", ["--version"], { allowFailure: true });
    if (wingetProbe.code !== 0) {
      fail(
        "这台机器没有 winget。请手动安装后重跑本命令：\n" +
          "  1) 从 https://www.libreoffice.org/download/ 下载 Windows x86-64 MSI\n" +
          "  2) pnpm run deps:install-libreoffice -- --msi <MSI 路径>",
      );
    }
    log("通过 winget 安装 LibreOffice（会弹一次 UAC 授权）...");
    const result = await run(
      "winget",
      [
        "install",
        "--id",
        "TheDocumentFoundation.LibreOffice",
        "--exact",
        "--accept-package-agreements",
        "--accept-source-agreements",
        "--silent",
      ],
      { allowFailure: true },
    );
    if (result.code !== 0) {
      fail(
        `winget 安装未成功（退出码 ${result.code}）。可改用离线 MSI：\n` +
          "  pnpm run deps:install-libreoffice -- --msi <MSI 路径>",
      );
    }
  }

  // 能力探测结果有缓存，装完必须能命中 soffice.com 才算成功。
  const soffice = windowsSofficeCandidates().find((candidate) => existsSync(candidate));
  if (!soffice) {
    fail(
      "安装流程结束，但没有探测到 soffice.com。\n" +
        "如果是 winget 刚装完，请重开一个终端再执行本命令确认。",
    );
  }
  log(`OK  LibreOffice 可执行文件：${soffice}`);

  if (withPdfTools) {
    for (const id of ["oschwartz10612.Poppler", "ImageMagick.ImageMagick"]) {
      log(`安装 ${id}...`);
      await run(
        "winget",
        [
          "install",
          "--id",
          id,
          "--exact",
          "--accept-package-agreements",
          "--accept-source-agreements",
          "--silent",
        ],
        { allowFailure: true },
      );
    }
  }

  log("下一步：重启后端服务（能力探测结果有缓存，不重启不生效）。");
  log("Windows 上 LibreOffice 直接用系统字体，不需要 FONTCONFIG_FILE。");
}

async function linuxInstall() {
  const candidates = [
    ["apt-get", ["install", "-y", "libreoffice"]],
    ["dnf", ["install", "-y", "libreoffice"]],
    ["pacman", ["-S", "--noconfirm", "libreoffice-fresh"]],
  ];
  for (const [command, args] of candidates) {
    const probe = await run(command, ["--version"], { allowFailure: true });
    if (probe.code !== 0) continue;
    log(`使用 ${command} 安装 LibreOffice（可能需要 sudo）`);
    const result = await run("sudo", [command, ...args], { allowFailure: true });
    if (result.code !== 0) fail(`${command} 安装失败，请手动安装 LibreOffice。`);
    log("完成。");
    return;
  }
  fail("未识别到可用的包管理器。请用系统包管理器安装 libreoffice。");
}

async function main() {
  const options = parseOptions();
  if (process.platform === "darwin") return macInstall();
  if (process.platform === "win32") return windowsInstall(options);
  if (process.platform === "linux") return linuxInstall();
  warn(`未支持的平台 ${process.platform}，请手动安装 LibreOffice。`);
}

try {
  await main();
} catch (error) {
  fail(error?.message || String(error));
}
