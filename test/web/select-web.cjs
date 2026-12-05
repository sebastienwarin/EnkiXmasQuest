const { execFileSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");

function webPath(file) {
  return ["web/", "test/web/", "test/fixtures/"].some((prefix) => file.startsWith(prefix)) ||
    [".gitea/workflows/web.yaml", "tools/Serve-Admin.cjs", "GAME_SPEC.md", "TECHNICAL_CONTRACTS.md"].includes(file);
}

function select(env, git = (args) => execFileSync("git", args, { encoding: "utf8" })) {
  if (env.EVENT_NAME === "workflow_dispatch") return true;
  if (!["push", "pull_request"].includes(env.EVENT_NAME)) throw new Error("Unsupported Web CI event");
  const before = env.EVENT_NAME === "pull_request" ? env.BASE_SHA : env.BEFORE_SHA;
  let files;
  if (!before || /^0+$/.test(before)) {
    // First push/new branch: inspect the full tracked tree rather than skipping.
    files = git(["ls-files", "-z"]);
  } else {
    if (!/^[a-f0-9]{40,64}$/i.test(before)) throw new Error("Invalid CI base commit");
    files = git(["diff", "--no-renames", "--name-only", "-z",
      `${before}${env.EVENT_NAME === "pull_request" ? "..." : ".."}HEAD`, "--"]);
  }
  return files.split("\0").some(webPath);
}

if (require.main === module) {
  const relevant = select(process.env);
  if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is required");
  appendFileSync(process.env.GITHUB_OUTPUT, `relevant=${relevant}\n`);
  console.log(relevant ? "Web changes selected" : "No Web changes: no tests, Docker build or publication");
}
module.exports = { webPath, select };
