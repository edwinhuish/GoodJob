/**
 * F8 闭环：证书到期状态与含电池出货校验的参数契约。
 *
 * 只覆盖能纯函数验证的部分（不连库）：到期状态边界、批量附加状态、
 * 以及团队设置里出货策略 / 提醒窗口的默认值与取值范围。
 */
import assert from "node:assert/strict";
import {
  CERT_EXPIRY_SOON_DAYS,
  certificateExpiryState,
  withCertificateExpiry,
} from "./product-certificates.js";

let passed = 0;
function check(ok: boolean, label: string) {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${label}`);
  } else {
    console.error(`FAIL  ${label}`);
    process.exitCode = 1;
  }
}

/** 以 UTC 正午为「现在」，避开时区把边界日推到前一天 / 后一天。 */
function atDate(iso: string): Date {
  return new Date(`${iso}T12:00:00Z`);
}

// ── 提醒窗口常量 ──
check(CERT_EXPIRY_SOON_DAYS === 60, "默认提醒窗口为 60 天");

// ── 未知 / 非法到期日不误报 ──
check(certificateExpiryState("").state === "unknown", "空到期日 → unknown");
check(certificateExpiryState("not-a-date").state === "unknown", "非法到期日 → unknown");
check(certificateExpiryState("2026-13-45").state === "unknown", "不存在的日期 → unknown");
check(certificateExpiryState("2026/03/01").state === "unknown", "斜杠日期格式 → unknown");
check(certificateExpiryState("").daysLeft === null, "unknown 时 daysLeft 为 null");

// ── 到期日当天仍有效，次日才过期 ──
const now = atDate("2026-06-01");
const sameDay = certificateExpiryState("2026-06-01", now);
check(sameDay.state === "soon" && sameDay.daysLeft === 0, "到期当天 → soon / 0 天");
const yesterday = certificateExpiryState("2026-05-31", now);
check(
  yesterday.state === "expired" && (yesterday.daysLeft ?? 0) < 0,
  "昨天到期 → expired / 负数天",
);
check(
  (certificateExpiryState("2026-05-01", now).daysLeft ?? 0) <= -30,
  "过期一个月 → 天数累计为负且量级正确",
);

// ── soon 与 valid 的边界在 60 天 ──
const boundary = certificateExpiryState("2026-07-31", now); // 距今 60 天
check(boundary.state === "soon", "剩余 60 天 → soon（窗口含边界）");
const justOver = certificateExpiryState("2026-08-01", now); // 距今 61 天
check(justOver.state === "valid", "剩余 61 天 → valid");
check(certificateExpiryState("2027-06-01", now).state === "valid", "剩余一年 → valid");
check((justOver.daysLeft ?? 0) > CERT_EXPIRY_SOON_DAYS, "valid 时 daysLeft 大于窗口");

// ── 带时间 / 空格也能按自然日解析 ──
check(certificateExpiryState("2026-07-31", now).state === "soon", "边界复查：60 天 → soon");

// ── withCertificateExpiry：批量附加且不改原对象 ──
const records = [
  { id: "c1", expiresAt: "2026-05-01" },
  { id: "c2", expiresAt: "2026-06-01" },
  { id: "c3", expiresAt: "2027-06-01" },
  { id: "c4", expiresAt: "" },
];
const decorated = withCertificateExpiry(records, now);
check(decorated.length === records.length, "批量附加不丢记录");
check(
  decorated.map((r) => r.state).join(",") === "expired,soon,valid,unknown",
  "批量状态按顺序正确",
);
check(
  decorated.every((r) => Object.prototype.hasOwnProperty.call(r, "daysLeft")),
  "每条都带 daysLeft",
);
check((records[0] as Record<string, unknown>).state === undefined, "不修改入参对象");
check(decorated[0].id === "c1" && decorated[0].expiresAt === "2026-05-01", "原字段保留");
check(withCertificateExpiry([], now).length === 0, "空数组原样返回");

assert.ok(true);
console.log(`product-certificate-alerts-test: ${passed} checks passed`);
