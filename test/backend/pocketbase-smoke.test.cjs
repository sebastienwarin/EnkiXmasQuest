const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scriptPath = path.join(__dirname, "pocketbase-smoke.cjs");
const source = fs.readFileSync(scriptPath, "utf8");
const fixtures = fs.readFileSync(path.join(__dirname, "../fixtures/contract-v1.jsonl"), "utf8");

function context(overrides = {}) {
  const sandbox = vm.createContext({
    require, module: {}, process: { env: {} }, console: { error() {} },
    AbortSignal, __dirname, __filename: scriptPath, ...overrides,
  });
  vm.runInContext(source, sandbox, { filename: scriptPath });
  return sandbox;
}

test("Docker forwards shared fixtures to its stdin client without requiring a repository mount", async () => {
  const stop = new Error("client intercepted");
  let clientArgs;
  const sandbox = context({ require: (name) => name === "node:child_process" ? {
    spawnSync: (file, args, options) => {
      assert.equal(file, "docker");
      if (args.includes("--client")) {
        clientArgs = args;
        assert.equal(options.input, source);
        throw stop;
      }
      const stdout = args.includes("--version") ? "0.40.5" : args[0] === "inspect" ?
        JSON.stringify({ Running: true, Health: { Status: "healthy" } }) : "";
      return { status: 0, stdout, stderr: "" };
    },
  } : require(name) });
  await assert.rejects(vm.runInContext('dockerSmoke("quest-pb-test")', sandbox), (error) => error === stop);
  assert.ok(clientArgs.includes(`SMOKE_CONTRACT_V1=${fixtures}`));

  const networkReached = new Error("fixture parsed, network reached");
  const client = context({
    __dirname: "/unmounted/test/backend",
    process: { env: { SMOKE_CONTRACT_V1: fixtures } },
    require: (name) => name === "node:fs" ? {
      readFileSync() { assert.fail("stdin client must not read repository files"); },
    } : require(name),
    fetch: async () => { throw networkReached; },
  });
  await assert.rejects(vm.runInContext("exerciseOperations('http://127.0.0.1:8090', {})", client),
    (error) => error === networkReached);
});