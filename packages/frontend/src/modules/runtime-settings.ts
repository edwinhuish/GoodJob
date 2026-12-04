/**
 * 系统设置 · 运行时配置（保存后立即生效，不用重启）。
 *
 * 配置项由后端 runtime-settings.ts 的 spec 决定，这里只渲染当前已开放的物流查询两项：
 *  - trackingProvider：enum，17track / mock
 *  - tracking17TrackToken：secret，只写不读，留空表示不修改
 */
import { qs } from "./shared";
import { api, setButtonPending, toast } from "./ui";

interface RuntimeSettingView {
  key: string;
  type: string;
  value: string;
  hasValue: boolean;
  source: "app_settings" | "env" | "none";
}

interface RuntimeSettingsPayload {
  settings: RuntimeSettingView[];
  canManage: boolean;
}

let runtimeSettingsLoading = false;

function settingOf(payload: RuntimeSettingsPayload, key: string) {
  return payload.settings.find((item) => item.key === key);
}

function renderStatus(payload: RuntimeSettingsPayload) {
  const badge = qs<HTMLElement>("#runtimeSettingsStatus");
  if (!badge) return;
  const provider = settingOf(payload, "trackingProvider");
  const token = settingOf(payload, "tracking17TrackToken");
  const mode = provider?.value || "mock";
  badge.className = "badge";
  if (mode === "17track" && token?.hasValue) {
    badge.classList.add("green");
    badge.textContent = token.source === "env" ? "17TRACK · 来自环境变量" : "17TRACK 已配置";
    return;
  }
  if (mode === "17track") {
    badge.classList.add("amber");
    badge.textContent = "17TRACK · 缺少 Token";
    return;
  }
  badge.classList.add("amber");
  badge.textContent = "模拟轨迹（仅演示）";
}

function fillForm(payload: RuntimeSettingsPayload) {
  const provider = settingOf(payload, "trackingProvider");
  const select = qs<HTMLSelectElement>("#runtimeTrackingProvider");
  if (select) select.value = provider?.value || "mock";

  const token = settingOf(payload, "tracking17TrackToken");
  const input = qs<HTMLInputElement>("#runtimeTracking17TrackToken");
  if (input) {
    input.value = "";
    input.placeholder = token?.hasValue
      ? "已保存，留空表示不修改"
      : "在 17track.net 控制台获取的 API Token";
  }

  renderStatus(payload);

  const canManage = payload.canManage;
  const saveButton = qs<HTMLButtonElement>("#runtimeSettingsSaveButton");
  if (saveButton) saveButton.disabled = !canManage;
  if (select) select.disabled = !canManage;
  if (input) input.disabled = !canManage;
  const readonlyHint = qs<HTMLElement>("#runtimeSettingsReadonlyHint");
  if (readonlyHint) readonlyHint.hidden = canManage;
}

export async function loadRuntimeSettings(options: { silent?: boolean } = {}) {
  if (!qs<HTMLElement>("#runtimeSettingsSection")) return;
  if (runtimeSettingsLoading) return;
  runtimeSettingsLoading = true;
  try {
    const payload = await api<RuntimeSettingsPayload>("/api/runtime-settings");
    fillForm(payload);
  } catch (error) {
    if (!options.silent)
      toast(error instanceof Error ? error.message : "物流查询配置加载失败", "error");
  } finally {
    runtimeSettingsLoading = false;
  }
}

async function save(button: HTMLButtonElement | null) {
  const patch: Record<string, string> = {
    trackingProvider: qs<HTMLSelectElement>("#runtimeTrackingProvider")?.value || "mock",
  };
  const token = qs<HTMLInputElement>("#runtimeTracking17TrackToken")?.value.trim() || "";
  if (token && !token.includes("****")) patch.tracking17TrackToken = token;
  try {
    setButtonPending(button, true, "保存物流配置", "保存中…");
    await api("/api/runtime-settings", { method: "PUT", body: JSON.stringify(patch) });
    toast("物流查询配置已保存并生效", "success");
    await loadRuntimeSettings({ silent: true });
  } catch (error) {
    toast(error instanceof Error ? error.message : "保存失败", "error");
  } finally {
    setButtonPending(button, false, "保存物流配置", "保存中…");
  }
}

/** 幂等绑定：settings 视图每次进入都会调，用 onclick 覆盖而不是累计监听 */
export function initRuntimeSettings() {
  const saveButton = qs<HTMLButtonElement>("#runtimeSettingsSaveButton");
  if (saveButton) saveButton.onclick = () => void save(saveButton);
  void loadRuntimeSettings({ silent: true });
}
