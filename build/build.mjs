// 平台无关的构建层：调用各工作区包自己的 build 脚本产出运行所需 dist。
// mac / win 的打包逻辑共用这里，只有「把构建产物放进何种安装包」的环节才各写一份。
//
// 单独运行：node build/build.mjs
import { PNPM_BIN, fail, log, run } from "./common.mjs";

// 发行产物需要的三个包，顺序即构建顺序（后端与前端互不依赖，communication 内含前端与后端）。
// 使用各包 package.json 里定义的 build 脚本，不在构建层重复书写 tsc / vite 命令。
const BUILD_TARGETS = ["goodjob-crm-backend", "goodjob-crm-frontend", "whatsapp-crm-plugin"];

// 逆向依赖顺序用于清理，避免 turbo/工作区缓存带来陈旧产物。
const CLEAN_TARGETS = [...BUILD_TARGETS].reverse();

export async function cleanWorkspace() {
  log("清理各包构建产物");
  for (const name of CLEAN_TARGETS) {
    await run(PNPM_BIN, ["--filter", name, "run", "clean"], { allowFailure: true });
  }
}

export async function buildWorkspace() {
  log("构建 CRM 后端、前端与 Communication 服务");
  for (const name of BUILD_TARGETS) {
    log(`  构建 ${name}`);
    await run(PNPM_BIN, ["--filter", name, "run", "build"]);
  }
  log("各包构建完成");
}

// 供打包脚本调用：先清理再构建，保证 dist 与当前源码一致。
export async function buildAll() {
  await cleanWorkspace();
  await buildWorkspace();
}

// 直接执行时作为独立构建入口。
if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await buildAll();
  } catch (error) {
    fail(error?.message || String(error));
  }
}
