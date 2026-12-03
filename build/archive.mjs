// 发行打包的归档能力：mac 用 tar.gz，win 用 zip。
// 放在 build/lib/ 下，node 会按目录向上解析到仓库根 node_modules。
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { createWriteStream } from "node:fs";
import { TarArchive, ZipArchive } from "archiver";
import yauzl from "yauzl";
import { ensureDir } from "./common.mjs";

// 打包成 tar.gz；tar 能保留符号链接，node_modules 需要它。
async function createTarGz(sourceDir, outFile) {
  await ensureDir(path.dirname(outFile));
  const output = createWriteStream(outFile);
  const archive = new TarArchive({ gzip: true, gzipOptions: { level: 9 } });
  const done = new Promise((resolve, reject) => {
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
  });
  archive.pipe(output);
  archive.directory(sourceDir, false);
  await archive.finalize();
  await done;
}

// 打包成 zip，并在压缩包内保留顶层目录名（等同于 zip -r out.zip <dir>）。
async function createZipWithRoot(sourceDir, outFile, rootName = path.basename(sourceDir)) {
  await ensureDir(path.dirname(outFile));
  const output = createWriteStream(outFile);
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const done = new Promise((resolve, reject) => {
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
  });
  archive.pipe(output);
  archive.directory(sourceDir, rootName ?? false);
  await archive.finalize();
  await done;
}

// 解压 zip。
//
// 这里不使用 extract-zip：它把 yauzl 的 inflate 流交给 stream.pipeline 消费，
// 而几十 MB 的单条目（例如 node.exe）在流的末尾不会触发 end/close，
// pipeline 的 Promise 永不 resolve，构建会静默卡死。
// 改为只用 yauzl 遍历中央目录，再自行读本地文件头，
// 把压缩数据整块取回后用 zlib 同步解压写盘，绕开流式收尾问题。
async function readZipEntries(zipFile) {
  const zipfile = await new Promise((resolve, reject) => {
    yauzl.open(zipFile, { lazyEntries: true }, (error, handle) =>
      error ? reject(error) : resolve(handle),
    );
  });
  const entries = [];
  try {
    await new Promise((resolve, reject) => {
      zipfile.on("entry", (entry) => {
        entries.push(entry);
        zipfile.readEntry();
      });
      zipfile.on("end", resolve);
      zipfile.on("error", reject);
      zipfile.readEntry();
    });
  } finally {
    zipfile.close();
  }
  return entries;
}

async function readZipEntryData(handle, header, entry) {
  if (entry.compressedSize === 0) return Buffer.alloc(0);
  const { bytesRead: headerBytes } = await handle.read(
    header,
    0,
    30,
    entry.relativeOffsetOfLocalHeader,
  );
  if (headerBytes !== 30 || header.readUInt32LE(0) !== 0x04034b50) {
    throw new Error(`zip 本地文件头异常：${entry.fileName}`);
  }
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const dataStart = entry.relativeOffsetOfLocalHeader + 30 + nameLength + extraLength;
  const compressed = Buffer.alloc(entry.compressedSize);
  const { bytesRead } = await handle.read(compressed, 0, entry.compressedSize, dataStart);
  if (bytesRead !== entry.compressedSize) {
    throw new Error(
      `zip 条目读取不完整：${entry.fileName}（${bytesRead}/${entry.compressedSize}）`,
    );
  }
  if (entry.compressionMethod === 0) return compressed;
  if (entry.compressionMethod !== 8) {
    throw new Error(
      `zip 条目使用了不支持的压缩方式：${entry.compressionMethod}（${entry.fileName}）`,
    );
  }
  const data = zlib.inflateRawSync(compressed);
  if (data.length !== entry.uncompressedSize) {
    throw new Error(
      `zip 条目解压后大小不符：${entry.fileName}（${data.length}/${entry.uncompressedSize}）`,
    );
  }
  return data;
}

async function extractZipFile(zipFile, destDir) {
  const root = path.resolve(destDir);
  await ensureDir(root);
  const entries = await readZipEntries(zipFile);
  const handle = await fs.open(zipFile, "r");
  const header = Buffer.alloc(30);
  try {
    for (const entry of entries) {
      const target = path.resolve(root, entry.fileName);
      // 防止 zip slip：条目路径必须落在目标目录内。
      if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
        throw new Error(`zip 条目路径越界：${entry.fileName}`);
      }
      if (entry.fileName.endsWith("/")) {
        await ensureDir(target);
        continue;
      }
      await ensureDir(path.dirname(target));
      await fs.writeFile(target, await readZipEntryData(handle, header, entry));
    }
  } finally {
    await handle.close();
  }
}

// 断言压缩包只有一个顶层目录，返回该目录路径（mac / win 产物都遵循这一约定）。
async function requireSingleTopLevelDir(root) {
  const topLevel = (await fs.readdir(root, { withFileTypes: true })).filter((entry) =>
    entry.isDirectory(),
  );
  if (topLevel.length !== 1) throw new Error(`压缩包结构异常，顶层目录数量为 ${topLevel.length}`);
  return path.join(root, topLevel[0].name);
}

export { createTarGz, createZipWithRoot, extractZipFile, requireSingleTopLevelDir };
