import { inflateSync, constants as zlibConstants } from "node:zlib";

// ---------------------------------------------------------------------------
// 极简 PDF 文本抽取。
//
// 目标：不引入任何原生依赖（服务器镜像不带 poppler / pdfium），把进项发票这类
// 「电子版 PDF」里的文字层捞出来，交给正则做字段启发式提取。
//
// 做法（只覆盖绝大多数电子发票的形态）：
//   1. 找所有 stream ... endstream，按字典里的 /Filter 决定要不要 inflate；
//   2. 从内容流里抓 Tj / TJ / ' / " 四种文本操作符的字面量串；
//   3. 字面量串优先按 UTF-16BE（带 BOM）解，否则按 Windows-1252 近似；
//      十六进制串按 UTF-16BE 解（发票常见）。
//
// 扫描版（纯图片）PDF 拿不到文字，返回空串，由前端走手工补录。
// ---------------------------------------------------------------------------

const MAX_STREAMS = 4000;
const MAX_INFLATED_BYTES = 16 * 1024 * 1024;

function bufferIndexOf(buffer: Buffer, needle: Buffer, from = 0): number {
  return buffer.indexOf(needle, from);
}

/** 解开 PDF 的 FlateDecode 流；其它过滤器（DCT/JBIG2/CCITT 等）一律跳过。 */
function inflateStream(raw: Buffer): Buffer | null {
  try {
    return inflateSync(raw, {
      maxOutputLength: MAX_INFLATED_BYTES,
      finishFlush: zlibConstants.Z_SYNC_FLUSH,
    });
  } catch {
    try {
      return inflateSync(raw, { maxOutputLength: MAX_INFLATED_BYTES });
    } catch {
      return null;
    }
  }
}

function decodeLiteralString(bytes: Buffer): string {
  // 注释里提到过：UTF-16BE BOM (FE FF) → UTF-16BE；否则按 Latin-1 近似。
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

function decodeHexString(hex: string): string {
  const clean = hex.replace(/[^0-9A-Fa-f]/gu, "");
  if (!clean) return "";
  const bytes = Buffer.from(clean.length % 2 ? `${clean}0` : clean, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
    return decodeLiteralString(bytes);
  // 无 BOM 的十六进制串大多仍是 UTF-16BE（发票文本层），奇数位出现 0x00 就是证据。
  let zeroHighBytes = 0;
  for (let i = 0; i + 1 < bytes.length; i += 2) if (bytes[i] === 0x00) zeroHighBytes += 1;
  if (bytes.length >= 4 && zeroHighBytes >= bytes.length / 4) {
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2)
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  }
  return decodeLiteralString(bytes);
}

/** 从一段内容流里按出现顺序收集文本片段。 */
function extractTextOperators(content: string): string[] {
  const pieces: string[] = [];
  let i = 0;
  const push = (text: string) => {
    if (text.trim()) pieces.push(text);
  };
  while (i < content.length) {
    const ch = content[i];
    if (ch === "(") {
      // 字面量串：处理 \( \) \\ 与八进制转义。
      const bytes: number[] = [];
      let depth = 1;
      i += 1;
      while (i < content.length && depth > 0) {
        const c = content[i];
        if (c === "\\") {
          const next = content[i + 1] || "";
          if (/[0-7]/u.test(next)) {
            const octal = content.slice(i + 1, i + 4).match(/^[0-7]{1,3}/u)?.[0] || "0";
            bytes.push(parseInt(octal, 8) & 0xff);
            i += 1 + octal.length;
            continue;
          }
          const map: Record<string, number> = {
            n: 10,
            r: 13,
            t: 9,
            b: 8,
            f: 12,
            "(": 40,
            ")": 41,
            "\\": 92,
          };
          if (next in map) bytes.push(map[next]);
          else if (next === "\n" || next === "\r") {
            /* 续行，丢弃 */
          } else bytes.push(next.charCodeAt(0) || 0);
          i += 2;
          continue;
        }
        if (c === "(") {
          depth += 1;
          bytes.push(40);
          i += 1;
          continue;
        }
        if (c === ")") {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
          bytes.push(41);
          i += 1;
          continue;
        }
        bytes.push(c.charCodeAt(0) & 0xff);
        i += 1;
      }
      // 字面量串绝大多数出自 Tj / TJ，非正文的串（如 /Title (...)）也一并收下，
      // 反正后续按正则找字段，多余噪声不影响命中。
      push(decodeLiteralString(Buffer.from(bytes)));
      continue;
    }
    if (ch === "<" && content[i + 1] !== "<") {
      const end = content.indexOf(">", i + 1);
      if (end === -1) break;
      const hex = content.slice(i + 1, end);
      if (/^[0-9A-Fa-f\s]+$/u.test(hex)) push(decodeHexString(hex));
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return pieces;
}

/**
 * 抽取 PDF 文本层。返回片段数组，调用方自行拼接（发票字段有固定换行结构，
 * 保留片段边界比直接拼成一整段更好定位）。
 */
export function extractPdfText(buffer: Buffer): string[] {
  const out: string[] = [];
  const streamMarker = Buffer.from("stream", "latin1");
  const endMarker = Buffer.from("endstream", "latin1");
  let cursor = 0;
  let guard = 0;
  while (guard < MAX_STREAMS) {
    guard += 1;
    const start = bufferIndexOf(buffer, streamMarker, cursor);
    if (start === -1) break;
    // "stream" 后必须跟 EOL（CRLF 或 LF），否则是 "endstream" 之类误命中。
    let bodyStart = start + streamMarker.length;
    if (buffer[bodyStart] === 0x0d) bodyStart += 1;
    if (buffer[bodyStart] === 0x0a) bodyStart += 1;
    const end = bufferIndexOf(buffer, endMarker, bodyStart);
    if (end === -1) break;
    cursor = end + endMarker.length;
    const headerStart = Math.max(0, start - 800);
    const header = buffer.subarray(headerStart, start).toString("latin1");
    const dict = header.slice(header.lastIndexOf("<<"));
    if (/\/Subtype\s*\/Image/iu.test(dict) || /\/Image\b/u.test(dict)) continue;
    const raw = buffer.subarray(bodyStart, end);
    const isFlate = /\/FlateDecode/u.test(dict);
    const isIdentity = !isFlate;
    let decoded: Buffer | null = null;
    if (isFlate) decoded = inflateStream(raw);
    else if (isIdentity && !/\/(DCT|JPX|JBIG2|CCITT|RunLength|LZW)Decode/u.test(dict))
      decoded = raw;
    if (!decoded || !decoded.length) continue;
    const content = decoded.toString("latin1");
    if (!/\b(Tj|TJ)\b/u.test(content)) continue;
    out.push(...extractTextOperators(content));
  }
  return out;
}
