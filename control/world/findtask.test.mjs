// findtask.js 离线单测：任务化找人、暂停/继续/取消、中途改主意（不连设备）。
import { test } from 'node:test'; // eslint-disable-line no-unused-vars
import assert from 'node:assert/strict';
import {
  FIND_TASK_SCHEMA, createFindTask, nextFindAction, onWaypointDone, onFrame,
  selectCandidate, retarget, pause, resume, continueScan, cancel,
} from './findtask.js';

const BODY_PATH = [
  { yaw: 24, observe: true }, { yaw: 48, observe: true }, { yaw: 24, observe: false }, { yaw: 0, observe: false },
  { yaw: -24, observe: true }, { yaw: -48, observe: true }, { yaw: -24, observe: false }, { yaw: 0, observe: false },
];
const mk = (over = {}) => createFindTask({ id: 't1', scope: 'body', side: null, startYaw: 0, waypoints: BODY_PATH, ...over });
const zero = (yaw) => ({ yaw, count: 0, candidates: [], t: 1 });

test('建任务：首拍是起始朝向的 observe，不先动 yaw；schema/初始字段稳定', () => {
  const s = mk();
  assert.equal(s.schema, FIND_TASK_SCHEMA);
  assert.equal(s.status, 'scanning');
  assert.deepEqual(nextFindAction(s), { type: 'observe', yaw: 0, phase: 'initial' });
  assert.equal(s.lastYaw, 0);
  assert.equal(s.generation, 0);
});

test('起始即找到：停、不补演路径；选候选后改主意 → 同 yaw 重看、旧候选失效', () => {
  let s = mk();
  s = onFrame(s, { yaw: 0, count: 2, candidates: [{ x: 10, y: 10, w: 30, h: 30 }, { x: 80, y: 20, w: 32, h: 32 }], t: 2.5 });
  assert.equal(s.status, 'awaiting_choice');
  assert.equal(nextFindAction(s), null, '有候选必须停，不能继续原路线');
  assert.equal(s.cursor, 0);
  s = selectCandidate(s, { x: 80, y: 20, w: 32, h: 32 });
  assert.equal(s.status, 'locked');
  assert.equal(s.chosen.generation, 0);
  assert.equal(nextFindAction(s), null);
  s = retarget(s, '不是戴帽子的，是他手上的鸭子');
  assert.equal(s.status, 'retargeted');
  assert.equal(s.generation, 1);
  assert.equal(s.chosen, null);
  assert.equal(s.frames.length, 1, '旧帧留档');
  assert.deepEqual(nextFindAction(s), { type: 'observe', yaw: 0, phase: 'retarget', hint: '不是戴帽子的，是他手上的鸭子' });
  assert.throws(() => selectCandidate(s, { x: 80, y: 20, w: 32, h: 32 }), /no candidates awaiting/);
  s = onFrame(s, { yaw: 0, count: 0, candidates: [], t: 4.1 });
  assert.equal(s.status, 'needs_decision');
  assert.equal(s.endReason, 'retarget_look_empty');
  assert.equal(s.frames.at(-1).generation, 1);
  assert.equal(nextFindAction(s), null);
});

test('改主意的本轮新图里仍有候选：进入新一轮 awaiting_choice，只能选新 generation 的框', () => {
  let s = mk();
  s = onFrame(s, { yaw: 0, count: 1, candidates: [{ x: 5, y: 5, w: 20, h: 20 }], t: 1 });
  s = retarget(s, '看他手上的鸭子');
  s = onFrame(s, { yaw: 0, count: 2, candidates: [{ x: 50, y: 60, w: 12, h: 12 }, { x: 90, y: 90, w: 14, h: 14 }], t: 3 });
  assert.equal(s.status, 'awaiting_choice');
  assert.throws(() => selectCandidate(s, { x: 5, y: 5, w: 20, h: 20 }), /not in the latest candidate frame/);
  s = selectCandidate(s, { x: 50, y: 60, w: 12, h: 12 });
  assert.equal(s.chosen.generation, 1);
  assert.equal(s.chosen.yaw, 0);
});

test('全程无候选：按 plan 路线逐步走（含不观察的返程点），最后 done/scan_exhausted，从不自动多走', () => {
  let s = mk();
  const goes = [];
  const observes = [];
  let guard = 0;
  for (;;) {
    guard++; assert.ok(guard < 40, 'loop guard');
    const a = nextFindAction(s);
    if (!a) break;
    if (a.type === 'observe') {
      observes.push(a.yaw);
      s = onFrame(s, zero(a.yaw));
    } else if (a.type === 'go') {
      // observe 标志的点：到位后下一步应是 observe 同 yaw
      const idx = a.index;
      goes.push(a.yaw);
      s = onWaypointDone(s, a.yaw);
      if (BODY_PATH[idx].observe) assert.equal(nextFindAction(s).yaw, a.yaw);
      else if (s.cursor >= BODY_PATH.length) assert.equal(s.status, 'done');
    } else assert.fail('unexpected action ' + a.type);
  }
  assert.deepEqual(goes, [24, 48, 24, 0, -24, -48, -24, 0]);
  assert.deepEqual(observes, [0, 24, 48, -24, -48]);
  assert.equal(s.status, 'done');
  assert.equal(s.endReason, 'scan_exhausted');
});

test('扫描中途暂停/恢复：cursor 与等待中的 observe 不丢，不重走已走段', () => {
  let s = mk();
  s = onFrame(s, zero(0));
  assert.equal(nextFindAction(s).yaw, 24);
  s = onWaypointDone(s, 24);
  assert.deepEqual(nextFindAction(s), { type: 'observe', yaw: 24, phase: 'waypoint' });
  s = pause(s, 'user_talking');
  assert.equal(s.status, 'paused');
  assert.equal(nextFindAction(s), null);
  assert.throws(() => onFrame(s, zero(24)), /only accepted/);
  assert.throws(() => pause(s, 'again'), /only in active/);
  s = resume(s);
  assert.equal(s.status, 'scanning');
  assert.deepEqual(nextFindAction(s), { type: 'observe', yaw: 24, phase: 'waypoint' });
  s = onFrame(s, zero(24));
  assert.deepEqual(nextFindAction(s), { type: 'go', yaw: 48, observe: true, index: 1 });
});

test('扫描中途改主意：旧候选清空、generation+1、停在 lastYaw 新取一帧；continueScan 从原 cursor 接着走', () => {
  let s = mk();
  s = onFrame(s, zero(0));
  s = onWaypointDone(s, 24);
  s = onFrame(s, zero(24));
  s = onWaypointDone(s, 48);
  assert.equal(s.waitingObserve, 48);
  assert.equal(s.cursor, 2);
  s = retarget(s, '不是戴帽子的，是他手上的鸭子');
  assert.equal(s.generation, 1);
  assert.equal(s.lastYaw, 48);
  assert.deepEqual(nextFindAction(s), { type: 'observe', yaw: 48, phase: 'retarget', hint: '不是戴帽子的，是他手上的鸭子' });
  s = onFrame(s, zero(48));
  assert.equal(s.status, 'needs_decision');
  s = continueScan(s);
  assert.equal(s.status, 'scanning');
  assert.deepEqual(nextFindAction(s), { type: 'go', yaw: 24, observe: false, index: 2 });
});

test('中途取消：不再下发、不自动回位（lastYaw 停在被取消处），终态不能被 resume/retarget 复活', () => {
  let s = mk();
  s = onFrame(s, zero(0));
  s = onWaypointDone(s, 24);
  s = cancel(s, 'user_said_stop');
  assert.equal(s.status, 'cancelled');
  assert.equal(s.lastYaw, 24);
  assert.equal(nextFindAction(s), null);
  assert.equal(s.cursor, 1, '已走段只留记录，不产生回位动作');
  assert.equal(s.history.at(-1).autoReturn, false);
  assert.throws(() => resume(s), /only from paused/);
  assert.throws(() => retarget(s, '再来'), /cannot retarget/);
  assert.equal(cancel(s, 'again'), s);
});

test('纯函数：任何操作不改传入状态（旧帧/旧选择仍在原对象里）', () => {
  const s0 = mk();
  Object.freeze(s0.waypoints);
  let s = onFrame(s0, { yaw: 0, count: 1, candidates: [{ x: 1, y: 2, w: 3, h: 4 }], t: 1 });
  assert.equal(s0.startObserved, false);
  assert.equal(s0.frames.length, 0);
  assert.equal(s.status, 'awaiting_choice');
  const s2 = retarget(s, '看手');
  assert.equal(s.status, 'awaiting_choice');
  assert.equal(s.chosen, null);
  const s3 = pause(s2, 'x');
  assert.equal(s2.status, 'retargeted');
  assert.equal(s3.status, 'paused');
  assert.throws(() => createFindTask({ id: '', scope: 'body', startYaw: 0, waypoints: [] }), /id required/);
  assert.throws(() => createFindTask({ id: 'x', scope: 'turn', startYaw: 0, waypoints: [] }), /scope must/);
  assert.throws(() => onWaypointDone(s, 24), /only in scanning/);
});
