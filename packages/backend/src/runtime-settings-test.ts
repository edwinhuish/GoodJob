import assert from "node:assert/strict";
import {
  applyRuntimeSettings,
  loadRuntimeSettingsFromDb,
  runtimeSettingBoolean,
  runtimeSettingNumber,
  runtimeSettingSecret,
  runtimeSettingString,
  runtimeSettingsStatus,
  RUNTIME_SETTINGS_KEY,
  RUNTIME_SETTING_SPECS,
  saveRuntimeSettings,
  setRuntimeSetting,
} from "./runtime-settings.js";

process.env.NODE_ENV = "test";
process.env.CRM_STORE = "memory";
delete process.env.TRACKING_PROVIDER;
delete process.env.TRACKING_17TRACK_TOKEN;

applyRuntimeSettings({});
assert.equal(runtimeSettingString("trackingProvider"), "");
assert.equal(runtimeSettingSecret("tracking17TrackToken"), "");

// 运行时设置优先于 env
process.env.TRACKING_PROVIDER = "mock";
assert.equal(runtimeSettingString("trackingProvider"), "mock");
applyRuntimeSettings({ trackingProvider: "17track" });
assert.equal(runtimeSettingString("trackingProvider"), "17track");

// enum 非法值被丢弃，回落 env
setRuntimeSetting("trackingProvider", "unknown");
assert.equal(runtimeSettingString("trackingProvider"), "mock");

// secret 不回显明文，只标记 hasValue
setRuntimeSetting("tracking17TrackToken", "  token-123  ");
assert.equal(runtimeSettingSecret("tracking17TrackToken"), "token-123");
const tokenStatus = runtimeSettingsStatus().find((item) => item.key === "tracking17TrackToken");
assert.equal(tokenStatus?.value, "");
assert.equal(tokenStatus?.hasValue, true);
assert.equal(tokenStatus?.source, "app_settings");

// 其余类型辅助函数走 spec 兜底
assert.equal(runtimeSettingNumber("not-exist", 5), 5);
assert.equal(runtimeSettingBoolean("not-exist", true), true);
assert.equal(RUNTIME_SETTING_SPECS.length >= 2, true);

// 保存后落盘（内存档位）+ 立即生效
await saveRuntimeSettings({ trackingProvider: "mock", tracking17TrackToken: "abc" });
assert.equal(runtimeSettingString("trackingProvider"), "mock");
assert.equal(runtimeSettingSecret("tracking17TrackToken"), "abc");

// 清空快照后从持久化回填
applyRuntimeSettings({});
await loadRuntimeSettingsFromDb();
assert.equal(runtimeSettingString("trackingProvider"), "mock");
assert.equal(runtimeSettingSecret("tracking17TrackToken"), "abc");

// 持久化 key 稳定
assert.equal(RUNTIME_SETTINGS_KEY, "runtime_settings");

delete process.env.TRACKING_PROVIDER;
applyRuntimeSettings({});
console.log("runtime settings tests: OK");
