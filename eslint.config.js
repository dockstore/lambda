const js = require("@eslint/js");
const globals = require("globals");
const prettierRecommended = require("eslint-plugin-prettier/recommended");

module.exports = [
  { ignores: ["**/.aws-sam/**", "**/node_modules/**"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2021,
      sourceType: "commonjs",
      globals: {
        ...globals.commonjs,
        ...globals.node,
        ...globals.jasmine,
      },
    },
  },
  // Last, so it switches off any rules that conflict with Prettier
  prettierRecommended,
];
