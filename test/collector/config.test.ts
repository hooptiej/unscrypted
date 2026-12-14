import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../../src/collector/config";

test("reads projects and their containers", () => {
  assert.deepEqual(parseConfig('{"projects":[{"name":"app","containers":["app","app-test"]}]}'),
    [{ name: "app", containers: ["app", "app-test"] }]);
});

test("says what is wrong with a bad file", () => {
  assert.throws(() => parseConfig("{"), /isn't valid JSON/);
  assert.throws(() => parseConfig('{"projects":[{"name":"app","containers":[]}]}'), /"app" lists no containers/);
  assert.throws(() => parseConfig('{"projects":[{"name":"a","containers":["x y"]}]}'), /"x y" isn't a container name/);
});
