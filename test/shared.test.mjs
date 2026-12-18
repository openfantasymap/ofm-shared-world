import { test } from "node:test";
import assert from "node:assert/strict";
import { fromMetres, interestFor, lonLatToPx, packState, pxToLonLat, sameSegment, toMetres, unpackState } from "../scripts/geo.js";
import { canClose, foldTurn, initialTurns, positionsAfter } from "../scripts/turns.js";

test("lon/lat, pixels and metres round-trip", () => {
  const bbox = [-0.0065, -0.0053, -0.0059, -0.0049], rect = { x: 400, y: 300, width: 4000, height: 3000 };
  const ll = pxToLonLat(2400, 1800, bbox, rect);
  const p = lonLatToPx(ll.lng, ll.lat, bbox, rect);
  assert.ok(Math.abs(p.x - 2400) < 1e-6 && Math.abs(p.y - 1800) < 1e-6);
  const m = toMetres(ll.lng, ll.lat), back = fromMetres(m.x, m.y);
  assert.ok(Math.abs(back.lng - ll.lng) < 1e-12);
  const i = interestFor(bbox);
  assert.ok(i.r >= 200 && Number.isInteger(i.x));
});

test("a table's tokens fit one state", () => {
  const toks = Array.from({ length: 40 }, (_, k) => ({ id: `token${k}xxxxxxxx`, x: 1000 + k, y: 2000 - k, n: `Name ${k}` }));
  const s = packState("tableA", { x: 1000, y: 2000 }, toks);
  assert.ok(JSON.stringify(s).length <= 500 && s.more === true && s.t.length > 5);
  const u = unpackState(s);
  assert.deepEqual(u[1], { id: "token1xxxxxxxx", x: 1001, y: 1999, name: "Name 1" });
  assert.deepEqual(unpackState({ x: "a" }), []);
});

test("segments match either way round", () => {
  assert.ok(sameSegment([0, 0, 10, 0], [10, 0.2, 0.1, 0], 0.5));
  assert.ok(!sameSegment([0, 0, 10, 0], [0, 0, 10, 2], 0.5));
});

test("a turn: open, submits (the last counts), close; late and stray events ignored", () => {
  let st = initialTurns();
  const ev = (seq, type, data) => ({ seq, type, data });
  st = foldTurn(st, ev(1, "turn-submit", { n: 1, tb: "A" }));
  assert.equal(st.open, null);
  st = foldTurn(st, ev(2, "turn-open", { n: 1, deadline: 1000, tb: "A" }));
  st = foldTurn(st, ev(3, "turn-open", { n: 1, tb: "B" }));
  assert.equal(st.open.openedBy, "A");
  st = foldTurn(st, ev(4, "turn-submit", { n: 1, tb: "B", moves: [["t", 1, 1]] }));
  assert.equal(canClose(st, ["A", "B"], 0), false);
  assert.equal(canClose(st, ["A", "B"], 1000), true, "deadline");
  st = foldTurn(st, ev(5, "turn-submit", { n: 1, tb: "A", moves: [["a", 2, 2]] }));
  st = foldTurn(st, ev(6, "turn-submit", { n: 1, tb: "B", moves: [["t", 9, 9, "Bo"]] }));
  assert.equal(canClose(st, ["A", "B"], 0), true, "all submitted");
  st = foldTurn(st, ev(7, "turn-close", { n: 1, tb: "B" }));
  st = foldTurn(st, ev(8, "turn-close", { n: 1, tb: "A" }));
  st = foldTurn(st, ev(9, "turn-submit", { n: 1, tb: "A" }));
  assert.equal(st.last, 1);
  assert.equal(st.open, null);
  const r = st.resolved[0];
  assert.deepEqual(r.tables, ["A", "B"], "in the order of their last submit");
  assert.deepEqual(positionsAfter(r).B.t, { x: 9, y: 9, name: "Bo" });
  st = foldTurn(st, ev(10, "turn-open", { n: 3, tb: "A" }));
  assert.equal(st.open, null, "turns go one by one");
  st = foldTurn(st, ev(11, "turn-open", { n: 2, tb: "A" }));
  assert.equal(st.open.n, 2);
});
