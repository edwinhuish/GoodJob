import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

// 只做低成本、高信号的检查：ESLint 负责明显缺陷，格式一律交给 prettier。
export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/dist-server/**",
      "**/.build/**",
      "**/coverage/**",
      "**/test-results/**",
      "**/playwright-report/**",
      "**/.data/**",
      "**/storage/**",
      "**/resources/**",
      "**/skills/**",
      ".tmp-*.mjs",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      "no-unused-vars": "off",
      // 默认报错，避免存量未使用变量持续堆积；确实需要保留的用 "_" 前缀。
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      // 这些命中都是「检测/剥离 \u0000-\u001f 控制字符」的输入清洗正则，是有意为之，规则关闭。
      "no-control-regex": "off",
      "no-useless-escape": "off",
      "no-regex-spaces": "error",
      // 环境 side-effect 脚本会先赋值再按平台覆盖，存量代码不为此改写。
      "prefer-const": "error",
      "@typescript-eslint/no-namespace": "error",
      "@typescript-eslint/no-empty-object-type": "error",
      "@typescript-eslint/no-non-null-asserted-optional-chain": "error",
      "@typescript-eslint/no-unused-expressions": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "no-extra-boolean-cast": "error",
      "no-unsafe-finally": "error",
      "no-useless-catch": "error",
      "no-irregular-whitespace": "error",
    },
  },
  prettier,
  {
    // 浏览器侧代码额外放开 DOM 全局，服务端代码用 node 全局即可。
    files: ["packages/frontend/src/**/*.{ts,tsx}", "packages/*/src/web/**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
);
