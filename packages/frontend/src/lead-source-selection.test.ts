import { describe, expect, it } from "vitest";
import { resolveLeadAiSearchDraft } from "./lead-ai-search.js";
import {
  isLeadSourceAutoSelected,
  isLeadSourceExecutable,
  resolveLeadSearchSources,
} from "./lead-source-selection.js";

describe("resolveLeadAiSearchDraft", () => {
  it("完整采用用户修改后的 AI 解析字段", () => {
    expect(
      resolveLeadAiSearchDraft({
        name: "Edited Mexico Filling Equipment",
        products: ["edited liquid filling machines"],
        markets: ["Mexico"],
        industries: ["coatings manufacturing"],
        exclusions: ["trading companies"],
        customerType: "终端工厂",
      }),
    ).toEqual({
      parsedName: "Edited Mexico Filling Equipment",
      products: ["edited liquid filling machines"],
      markets: ["Mexico"],
      industries: ["coatings manufacturing"],
      exclusions: ["trading companies"],
      customerType: "终端工厂",
      marketOpen: false,
    });
  });

  it("必填搜索词为空时停止，不能降级", () => {
    expect(() =>
      resolveLeadAiSearchDraft({
        name: "",
        products: [],
        markets: ["China"],
        industries: [],
        exclusions: [],
        customerType: "*",
      }),
    ).toThrow(/产品关键词不能为空/);
  });
});

describe("isLeadSourceExecutable", () => {
  it("ready + enabled + api 才可执行", () => {
    expect(
      isLeadSourceExecutable({ id: "ready", ready: true, enabled: true, accessMode: "api" }),
    ).toBe(true);
  });

  it("未启用不可执行", () => {
    expect(
      isLeadSourceExecutable({ id: "disabled", ready: true, enabled: false, accessMode: "api" }),
    ).toBe(false);
  });

  it("非 api 访问模式不可执行", () => {
    expect(
      isLeadSourceExecutable({
        id: "manual",
        ready: true,
        enabled: true,
        accessMode: "manual_assisted",
      }),
    ).toBe(false);
  });
});

describe("isLeadSourceAutoSelected", () => {
  it("内置免费源默认不自动选中", () => {
    expect(
      isLeadSourceAutoSelected({
        id: "free",
        tier: "free",
        ready: true,
        enabled: true,
        accessMode: "api",
        recommended: true,
      }),
    ).toBe(false);
  });

  it("byok_free 推荐源默认不自动选中", () => {
    expect(
      isLeadSourceAutoSelected({
        id: "byok-free",
        tier: "byok_free",
        ready: true,
        enabled: true,
        accessMode: "api",
        recommended: true,
      }),
    ).toBe(false);
  });

  it("已配置的搜索 API 自动进入默认来源，不被 AI 搜索绑架", () => {
    expect(
      isLeadSourceAutoSelected({
        id: "serper",
        tier: "byok_free",
        category: "web",
        capabilities: ["web"],
        hasApiKey: true,
        ready: true,
        enabled: true,
        accessMode: "api",
      }),
    ).toBe(true);
  });

  it("付费推荐源自动选中", () => {
    expect(
      isLeadSourceAutoSelected({
        id: "paid",
        tier: "paid",
        ready: true,
        enabled: true,
        accessMode: "api",
        recommended: true,
      }),
    ).toBe(true);
  });
});

describe("resolveLeadSearchSources", () => {
  it("未触碰选择时自动挑选可执行源，忽略未启用", () => {
    expect(
      resolveLeadSearchSources(
        [
          { id: "ai_search", ready: true, enabled: true, accessMode: "api" },
          { id: "gleif", ready: true, enabled: true, accessMode: "api", recommended: true },
          { id: "wikidata", ready: true, enabled: false, accessMode: "api", recommended: true },
        ],
        [],
        false,
      ),
    ).toEqual({ sources: ["ai_search", "gleif"], blocked: [], requiresSelection: false });
  });

  it("未触碰选择时过滤免费源，只保留已配置与付费源", () => {
    expect(
      resolveLeadSearchSources(
        [
          {
            id: "free",
            tier: "free",
            ready: true,
            enabled: true,
            accessMode: "api",
            recommended: true,
          },
          {
            id: "byok-free",
            tier: "byok_free",
            ready: true,
            enabled: true,
            accessMode: "api",
            recommended: true,
          },
          {
            id: "serper",
            tier: "byok_free",
            category: "web",
            capabilities: ["web"],
            hasApiKey: true,
            ready: true,
            enabled: true,
            accessMode: "api",
            recommended: false,
          },
          {
            id: "paid",
            tier: "paid",
            ready: true,
            enabled: true,
            accessMode: "api",
            recommended: true,
          },
        ],
        [],
        false,
      ),
    ).toEqual({ sources: ["serper", "paid"], blocked: [], requiresSelection: false });
  });

  it("显式选择未就绪源时阻塞并给出原因", () => {
    expect(
      resolveLeadSearchSources(
        [
          { id: "ai_search", ready: false, enabled: false, accessMode: "api" },
          { id: "gleif", ready: true, enabled: true, accessMode: "api", recommended: true },
        ],
        ["ai_search"],
        true,
      ),
    ).toEqual({
      sources: [],
      blocked: [{ id: "ai_search", reason: "not_ready" }],
      requiresSelection: false,
    });
  });

  it("显式选择未启用源时阻塞并给出原因", () => {
    expect(
      resolveLeadSearchSources(
        [
          { id: "serper", ready: true, enabled: false, accessMode: "api" },
          { id: "gleif", ready: true, enabled: true, accessMode: "api", recommended: true },
        ],
        ["serper"],
        true,
      ),
    ).toEqual({
      sources: [],
      blocked: [{ id: "serper", reason: "disabled" }],
      requiresSelection: false,
    });
  });

  it("触碰选择但未选任何源时要求重新选择", () => {
    expect(
      resolveLeadSearchSources(
        [{ id: "gleif", ready: true, enabled: true, accessMode: "api", recommended: true }],
        [],
        true,
      ),
    ).toEqual({ sources: [], blocked: [], requiresSelection: true });
  });

  it("显式选择非可执行源时阻塞并给出原因", () => {
    expect(
      resolveLeadSearchSources(
        [{ id: "importyeti", ready: true, enabled: true, accessMode: "manual_assisted" }],
        ["importyeti"],
        true,
      ),
    ).toEqual({
      sources: [],
      blocked: [{ id: "importyeti", reason: "not_executable" }],
      requiresSelection: false,
    });
  });
});
