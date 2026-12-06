/**
 * Shared jest config for the NestJS/TS packages.
 * Some newer deps (path-to-regexp 9, pulled in by Fastify) ship ESM only. Plain Node loads them fine,
 * but jest's CommonJS runtime can't, so those few files are compiled by ts-jest during tests.
 */
const ESM_ONLY = ["path-to-regexp", "cookie"];
const esm = ESM_ONLY.join("|");

/** @type {import("jest").Config} */
module.exports = {
  testEnvironment: "node",
  testRegex: ".*\\.spec\\.ts$",
  moduleFileExtensions: ["ts", "js", "json"],
  testTimeout: 20000,
  transform: {
    "^.+\\.ts$": "ts-jest",
    [`/node_modules/.*(${esm})/.+\\.js$`]: ["ts-jest", { tsconfig: { allowJs: true, module: "commonjs" }, diagnostics: false }],
  },
  transformIgnorePatterns: [`/node_modules/(?!.*(${esm})/)`],
};
