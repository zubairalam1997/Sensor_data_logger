const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

test("preload exposes historical sensor retrieval through controlled IPC", async () => {
  const calls = [];
  let exposedApi;
  const contextBridge = {
    exposeInMainWorld(name, api) {
      assert.equal(name, "api");
      exposedApi = api;
    },
  };
  const ipcRenderer = {
    invoke(...args) {
      calls.push(args);
      return Promise.resolve({ ok: true, readings: [] });
    },
    on() {},
  };
  const source = fs.readFileSync(path.join(__dirname, "..", "preload.js"), "utf8");

  vm.runInNewContext(source, {
    require(moduleName) {
      assert.equal(moduleName, "electron");
      return { contextBridge, ipcRenderer };
    },
  });

  const request = {
    sensorId: "configured-sensor",
    start: "2026-12-29T07:00:00.000Z",
    end: "2026-12-29T07:05:00.000Z",
  };
  assert.deepEqual(await exposedApi.getSensorHistory(request), { ok: true, readings: [] });
  assert.deepEqual(calls, [["get-sensor-history", request]]);
});
