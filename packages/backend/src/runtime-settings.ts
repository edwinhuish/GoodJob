import { readJsonSetting, writeJsonSetting } from "./json-settings.js";

/**
 * 运行时设置：可在网页端修改、保存后立即生效（不重启）。
 *
 * - 持久化：app_settings 表（json-settings 统一封装，内存档位存进程内），key = runtime_settings
 * - 读取：各模块调用 runtimeSetting* 取当前值，优先运行时设置，缺失时回落环境变量
 * - 生效：applyRuntimeSettings 只更新模块级快照，没有缓存或重启依赖
 *
 * 新增设置项时在 RUNTIME_SETTING_SPECS 里登记，前端按 spec 渲染，不需要另外写接口。
 */

export const RUNTIME_SETTINGS_KEY = "runtime_settings";

export type RuntimeSettingType = "string" | "secret" | "number" | "boolean" | "enum";

export interface RuntimeSettingSpec {
  key: string;
  type: RuntimeSettingType;
  label: string;
  description: string;
  /** 对应环境变量名：运行时未设置时的回落值 */
  envKey?: string;
  /** enum 可选值 */
  options?: string[];
  /** number 合法范围 */
  min?: number;
  max?: number;
}

export const RUNTIME_SETTING_SPECS: RuntimeSettingSpec[] = [
  {
    key: "trackingProvider",
    type: "enum",
    label: "物流查询方式",
    description: "17track 为真实轨迹查询；mock 仅用于演示，轨迹为模拟数据。",
    options: ["17track", "mock"],
    envKey: "TRACKING_PROVIDER",
  },
  {
    key: "tracking17TrackToken",
    type: "secret",
    label: "17TRACK Token",
    description: "在 17track.net 控制台获取的 API Token，用于查询真实物流轨迹。",
    envKey: "TRACKING_17TRACK_TOKEN",
  },
];

const SPEC_BY_KEY = new Map(RUNTIME_SETTING_SPECS.map((spec) => [spec.key, spec]));

/** 当前生效值（字符串；secret 同样以明文存在内存中） */
const current = new Map<string, string>();

function normalizeValue(spec: RuntimeSettingSpec, value: unknown): string {
  if (spec.type === "boolean") return value === true || value === "true" ? "true" : "false";
  if (spec.type === "number") {
    const num = Number(value);
    if (!Number.isFinite(num)) return "";
    const clamped = Math.min(spec.max ?? Number.MAX_SAFE_INTEGER, Math.max(spec.min ?? 0, num));
    return String(clamped);
  }
  const text = typeof value === "string" ? value.trim() : "";
  if (spec.type === "enum") return text && spec.options?.includes(text) ? text : "";
  return text;
}

/** 批量应用已持久化的设置（启动时从数据库回填 / PUT 后热更新） */
export function applyRuntimeSettings(values: Record<string, unknown>) {
  current.clear();
  for (const spec of RUNTIME_SETTING_SPECS) {
    const normalized = normalizeValue(spec, values[spec.key]);
    if (normalized) current.set(spec.key, normalized);
  }
}

/** 单条热更新（PUT 成功后调用，保证立即生效） */
export function setRuntimeSetting(key: string, value: unknown) {
  const spec = SPEC_BY_KEY.get(key);
  if (!spec) return;
  const normalized = normalizeValue(spec, value);
  if (normalized) current.set(key, normalized);
  else current.delete(key);
}

/** 启动时从持久化存储回填；失败时保持空快照（回落 env）。 */
export async function loadRuntimeSettingsFromDb() {
  const stored = await readJsonSetting<Record<string, unknown>>(RUNTIME_SETTINGS_KEY, {});
  applyRuntimeSettings(stored && typeof stored === "object" ? stored : {});
}

/** 页面保存：合并当前值后整体落库，并立即生效。 */
export async function saveRuntimeSettings(patch: Record<string, unknown>) {
  const merged: Record<string, unknown> = {};
  for (const spec of RUNTIME_SETTING_SPECS) {
    merged[spec.key] = spec.key in patch ? patch[spec.key] : current.get(spec.key);
  }
  applyRuntimeSettings(merged);
  await writeJsonSetting(RUNTIME_SETTINGS_KEY, merged);
}

function rawValue(key: string): string {
  const spec = SPEC_BY_KEY.get(key);
  const fromRuntime = current.get(key) || "";
  if (fromRuntime) return fromRuntime;
  return spec?.envKey ? (process.env[spec.envKey]?.trim() ?? "") : "";
}

export function runtimeSettingString(key: string): string {
  return rawValue(key);
}

export function runtimeSettingSecret(key: string): string {
  return rawValue(key);
}

export function runtimeSettingNumber(key: string, fallback: number): number {
  const num = Number(rawValue(key));
  return Number.isFinite(num) && rawValue(key) !== "" ? num : fallback;
}

export function runtimeSettingBoolean(key: string, fallback: boolean): boolean {
  const raw = rawValue(key);
  if (!raw) return fallback;
  return raw === "true";
}

/** 供设置页展示：当前值与配置来源 */
export function runtimeSettingsStatus() {
  return RUNTIME_SETTING_SPECS.map((spec) => {
    const value = rawValue(spec.key);
    return {
      key: spec.key,
      type: spec.type,
      label: spec.label,
      description: spec.description,
      options: spec.options,
      min: spec.min,
      max: spec.max,
      // secret 不回显明文，只标记是否已配置
      value: spec.type === "secret" ? "" : value,
      hasValue: Boolean(value),
      source: current.get(spec.key) ? "app_settings" : value ? "env" : "none",
    };
  });
}
