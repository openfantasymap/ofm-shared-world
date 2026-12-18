import { test } from "node:test";
import assert from "node:assert/strict";
import { httpBase, isLegacyBroker, latToY, lonToX, pickZoom, project, tilesCovering } from "../scripts/tiles.js";

test("tile numbers", () => {
  assert.equal(lonToX(0, 1), 1); assert.equal(lonToX(-180, 3), 0);
  assert.equal(latToY(0, 1), 1); assert.equal(latToY(85, 1), 0);
  // Bologna at z10
  assert.deepEqual([lonToX(11.3426, 10), latToY(44.4938, 10)], [544, 370]);
});

test("cover and zoom", () => {
  const small = [11.34, 44.49, 11.341, 44.4905];
  assert.equal(tilesCovering(small, 12).length, 1);
  assert.equal(pickZoom(small, [6, 8, 10, 12]), 12);
  const huge = [-100, -40, 100, 60];
  assert.equal(tilesCovering(huge, 12), null);
  assert.equal(pickZoom(huge, [6, 8, 10, 12]), 6);
});

test("broker urls", () => {
  assert.equal(httpBase("wss://geomqtt.fantasymaps.org/mqtt"), "https://geomqtt.fantasymaps.org");
  assert.equal(httpBase("ws://localhost:8083"), "http://localhost:8083");
  assert.ok(isLegacyBroker("wss://mqtt.fantasymaps.org:9001"));
  assert.ok(!isLegacyBroker("wss://geomqtt.fantasymaps.org/mqtt"));
});

test("projection includes the padding offset", () => {
  const p = project(1, 0, [0, 0, 2, 2], { x: 100, y: 50, width: 200, height: 200 });
  assert.deepEqual(p, { x: 100, y: 150 });
});
