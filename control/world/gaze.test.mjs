// GazeController 参考模型单测（离线，不连接设备/World 宿主）。
import { test } from 'node:test'; // eslint-disable-line no-unused-vars
import assert from 'node:assert/strict';
import { AUTONOMOUS, GazeController, PUPIL_LIMIT, clampPupil } from './gaze.js';

test('clampPupil 钳到 ±3 px 并取整；缺省/非数归零', () => {
  assert.deepEqual(clampPupil({ x: 9, y: -9 }), { x: 3, y: -3 });
  assert.deepEqual(clampPupil({ x: 2.4, y: -1.6 }), { x: 2, y: -2 });
  assert.deepEqual(clampPupil({}), { x: 0, y: 0 });
  assert.deepEqual(clampPupil(null), { x: 0, y: 0 });
  assert.deepEqual(PUPIL_LIMIT, { x: 3, y: 3 });
  assert.equal(AUTONOMOUS.periodMs, 3000);
});

test('自主轻瞥照 coo_idle 相位：右 [840,1200)、左 [1680,2040)，其余静息', () => {
  const g = new GazeController();
  assert.deepEqual(g.tick(0), { pupil: { x: 0, y: 0 }, source: 'rest', fixated: false, searching: false, scanning: false });
  assert.deepEqual(g.tick(839).pupil, { x: 0, y: 0 });
  assert.deepEqual(g.tick(840), { pupil: { x: 3, y: 0 }, source: 'autonomous', fixated: false, searching: false, scanning: true });
  assert.deepEqual(g.tick(1199).pupil, { x: 3, y: 0 });
  assert.deepEqual(g.tick(1200).pupil, { x: 0, y: 0 });
  assert.deepEqual(g.tick(1700).pupil, { x: -3, y: 0 });
  assert.deepEqual(g.tick(2040).pupil, { x: 0, y: 0 });
  assert.equal(g.tick(900).scanning, true);
  assert.equal(g.tick(1300).scanning, false);
});

test('周期回绕：3.9 s 相当于 0.9 s（右瞥）', () => {
  const g = new GazeController();
  assert.deepEqual(g.tick(3900), g.tick(900));
  assert.equal(g.tick(3900).source, 'autonomous');
  assert.equal(g.tick(-2100).pupil.x, 3);
});

test('显式注视压制自主轻瞥并保持，不随时长自行松眼', () => {
  const g = new GazeController();
  g.fixate({ x: 2, y: -1 });
  for (const t of [900, 1700, 3900, 9000, 60000]) {
    assert.deepEqual(g.tick(t), { pupil: { x: 2, y: -1 }, source: 'fixation', fixated: true, searching: false, scanning: false });
  }
  assert.equal(g.fixated, true);
});

test('注视偏移被钳制；fixate(null)/release 后按当前相位恢复自主轻瞥', () => {
  const g = new GazeController();
  g.fixate({ x: 99, y: -99 });
  assert.deepEqual(g.tick(0).pupil, { x: 3, y: -3 });
  g.release();
  assert.equal(g.fixated, false);
  assert.deepEqual(g.tick(900), { pupil: { x: 3, y: 0 }, source: 'autonomous', fixated: false, searching: false, scanning: true });
  assert.deepEqual(g.tick(1700).pupil, { x: -3, y: 0 });
  g.fixate({ x: 1, y: 1 });
  g.fixate(null);
  assert.equal(g.fixated, false);
});

test('搜索提示：眼睛先偏到一侧、不自主扫；注视优先于搜索', () => {
  const g = new GazeController();
  g.search('left');
  assert.deepEqual(g.tick(900), { pupil: { x: -3, y: 0 }, source: 'search', fixated: false, searching: true, scanning: false });
  assert.deepEqual(g.tick(1700).pupil, { x: -3, y: 0 });
  g.fixate({ x: 1, y: 2 });
  assert.equal(g.tick(900).source, 'fixation');
  g.fixate(null);
  assert.equal(g.tick(900).source, 'search', '注视解除后搜索提示仍在');
  g.search('right');
  assert.deepEqual(g.tick(0).pupil, { x: 3, y: 0 });
  g.clearSearch();
  assert.equal(g.tick(900).source, 'autonomous');
  g.search(null);
  assert.equal(g.searching, false);
  assert.throws(() => g.search('center'), TypeError);
});

test('低打扰 quiet：关掉自主轻瞥（静息），不影响注视/搜索', () => {
  const g = new GazeController({ quiet: true });
  assert.deepEqual(g.tick(900), { pupil: { x: 0, y: 0 }, source: 'rest', fixated: false, searching: false, scanning: false });
  g.search('right');
  assert.equal(g.tick(0).source, 'search');
  g.clearSearch();
  g.fixate({ x: 1, y: 0 });
  assert.equal(g.tick(0).source, 'fixation');
  g.release();
  g.setQuiet(false);
  assert.equal(g.tick(900).source, 'autonomous');
  assert.throws(() => g.tick(Number.NaN), TypeError);
});
