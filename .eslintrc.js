module.exports = {
  env: {
    commonjs: true,
    es2021: true,
    node: true,
    jasmine: true,
  },
  globals: {
    // Built into Node 18+, which ESLint 7's "node" environment doesn't know about
    fetch: "readonly",
    Response: "readonly",
  },
  extends: ["eslint:recommended", "prettier"],
  plugins: ["prettier"],
  parserOptions: {
    ecmaVersion: 12,
  },
  rules: {
    "prettier/prettier": ["error"],
  },
};
