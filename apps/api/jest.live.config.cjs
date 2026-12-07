// pnpm test:live: checks each outside service end to end with the real keys in the repo's .env (GO_LIVE.md §4).
// A service whose keys are missing is skipped, so this passes (with skips) on a machine without secrets.
module.exports = { ...require("../../jest.base.cjs"), testRegex: "test/live/.*\\.live\\.ts$", testTimeout: 60000 };
