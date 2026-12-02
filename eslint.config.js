const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  { ignores: ["node_modules/**", "uploads/**"] },
  js.configs.recommended,
  { files: ["**/*.js"], languageOptions: { ecmaVersion: 2024, sourceType: "commonjs", globals: globals.node }, rules: { "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_", ignoreRestSiblings: true }], "no-empty": ["error", { allowEmptyCatch: true }], "no-control-regex": "off", "no-misleading-character-class": "off" } },
  { files: ["public/**/*.js"], languageOptions: { sourceType: "module", globals: { ...globals.browser, ...globals.serviceworker } }, rules: { "no-throw-literal": "off" } },
  { files: ["public/widget.js", "public/sw.js"], languageOptions: { sourceType: "script" } },
];
