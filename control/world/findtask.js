// findtask.js — 「找人」任务化参考模型（阶段 3，2026-12-23）。
//
// 只描述一次 find 的任务状态与可做的下一步，不驱动硬件、不取景、不发 yaw。
// 目标：把「转一圈脚本」变成可暂停、可继续、可取消、可在中途改主意的任务记录：
//   scanning → (候选) awaiting_choice → locked → (改主意) retargeted → observe same yaw
//   scanning → paused → resume（保留 cursor / waitingObserve / lastYaw）
//   any active → cancelled（不再下发、不自动回位；历史保留）
// 当前未接入 vision.js / world.js；固件与工具面未改。所有函数纯函数：返回新状态，不改入参。

export const FIND_TASK_SCHEMA = 'rig_arm_find_task/v1';
export const ACTIVE = new Set(['scanning', 'retargeted', 'awaiting_choice', 'locked']);
export const TERMINAL = new Set(['done', 'cancelled']);

const clone = (v) => JSON.parse(JSON.stringify(v));

function assert(cond, msg) {
  if (!cond) throw new Error('findtask: ' + msg);
}

function withHistory(state, type, detail) {
  const history = [...state.history, { seq: state.seq, type, ...(detail || {}) }];
  return { ...state, seq: state.seq + 1, history };
}

// waypoints 与 vision.js plan(start, scope, side) 的输出同形：[{yaw, observe}]，不含起始朝向那一拍。
export function createFindTask({ id, scope, side = null, startYaw, waypoints }) {
  assert(typeof id === 'string' && id.length > 0, 'id required');
  assert(scope === 'head' || scope === 'body', 'scope must be head|body');
  assert(side == null || side === 'left' || side === 'right', 'side must be left|right|null');
  assert(Number.isFinite(startYaw) && Math.abs(startYaw) <= 150, 'startYaw must be within ±150');
  assert(Array.isArray(waypoints), 'waypoints array required');
  const state = {
    schema: FIND_TASK_SCHEMA,
    id, scope, side,
    startYaw,
    waypoints: waypoints.map((w, i) => {
      assert(Number.isFinite(w?.yaw) && typeof w?.observe === 'boolean', 'waypoint ' + i + ' needs yaw+observe');
      return { yaw: w.yaw, observe: w.observe };
    }),
    status: 'scanning',
    cursor: 0,
    startObserved: false,
    waitingObserve: null,
    lastYaw: startYaw,
    generation: 0,
    frames: [],
    chosen: null,
    hint: null,
    pauseReason: null,
    resumeStatus: null,
    endReason: null,
    seq: 0,
    history: [],
  };
  return withHistory(state, 'created', { scope, side, startYaw, waypoints: state.waypoints.length });
}

// 下一步该做什么：null 表示等外部决定/终态；done 只在状态上体现，不靠轮询产生动作。
export function nextFindAction(state) {
  if (state.status === 'scanning') {
    if (!state.startObserved) return { type: 'observe', yaw: state.startYaw, phase: 'initial' };
    if (state.waitingObserve !== null) return { type: 'observe', yaw: state.waitingObserve, phase: 'waypoint' };
    if (state.cursor < state.waypoints.length) {
      const w = state.waypoints[state.cursor];
      return { type: 'go', yaw: w.yaw, observe: w.observe, index: state.cursor };
    }
    return null;
  }
  if (state.status === 'retargeted') return { type: 'observe', yaw: state.lastYaw, phase: 'retarget', hint: state.hint };
  return null;
}

// 一次 move 到位并确认（固件侧仍由 vision.observe 的两次稳定反馈保证）。
export function onWaypointDone(state, yaw) {
  assert(state.status === 'scanning', 'waypoint done only in scanning');
  assert(state.waitingObserve === null, 'previous observation still pending');
  const w = state.waypoints[state.cursor];
  assert(w && w.yaw === yaw, 'unexpected waypoint yaw');
  let next = { ...state, cursor: state.cursor + 1, lastYaw: yaw,
    history: [...state.history, { seq: state.seq, type: 'waypoint_done', yaw }], seq: state.seq + 1 };
  if (w.observe) next = { ...next, waitingObserve: yaw };
  else if (next.cursor >= next.waypoints.length) next = { ...next, status: 'done', endReason: 'scan_exhausted' };
  return next;
}

// 一帧人脸提示。count>0 即停（疑似正脸）；count===0 推进；不改任何 yaw。
export function onFrame(state, { yaw, count, candidates = [], t = null }) {
  assert(state.status === 'scanning' || state.status === 'retargeted', 'frame only accepted in scanning/retargeted');
  if (state.status === 'scanning') {
    if (!state.startObserved) assert(yaw === state.startYaw, 'initial frame must be at startYaw');
    else assert(state.waitingObserve !== null && yaw === state.waitingObserve, 'frame yaw has no pending observation');
  } else {
    assert(yaw === state.lastYaw, 'retarget frame must be at lastYaw');
  }
  const frame = { yaw, count, candidates: clone(candidates), t, generation: state.generation, phase: state.status };
  const wasRetarget = state.status === 'retargeted';
  let next = { ...state, frames: [...state.frames, frame], startObserved: true, waitingObserve: null,
    history: [...state.history, { seq: state.seq, type: 'frame', yaw, count, generation: state.generation }], seq: state.seq + 1 };
  if (count > 0) return { ...next, status: 'awaiting_choice' };
  if (wasRetarget) return { ...next, status: 'needs_decision', endReason: 'retarget_look_empty' };
  if (next.cursor >= next.waypoints.length) return { ...next, status: 'done', endReason: 'scan_exhausted' };
  return next;
}

// 用户/模型选中本轮某一候选（框来自当前 generation 最近一帧有候选的图）；仅记录，不代表身份。
export function selectCandidate(state, box) {
  assert(state.status === 'awaiting_choice', 'no candidates awaiting choice');
  assert(box && typeof box === 'object', 'box required');
  const frame = [...state.frames].reverse().find(f => f.generation === state.generation && f.count > 0);
  assert(frame, 'no current-generation candidate frame');
  const hit = frame.candidates.some(c => ['x', 'y', 'w', 'h'].every(k => c[k] === box[k]));
  assert(hit, 'box not in the latest candidate frame');
  const chosen = { box: clone(box), yaw: frame.yaw, t: frame.t, generation: state.generation };
  return withHistory({ ...state, chosen, status: 'locked' }, 'selected', { generation: state.generation, yaw: frame.yaw });
}

// 中途改主意：旧候选/旧一轮候选全部失效（generation+1、chosen 清空、旧 frames 留档但不再可被选中）。
// 不盲跑旧路线：先停在 lastYaw 取一张新关键帧，由 Coo 看本轮图决定「够了/再看/问用户」。
export function retarget(state, hint) {
  assert(['scanning', 'retargeted', 'awaiting_choice', 'locked', 'needs_decision', 'paused'].includes(state.status), 'cannot retarget in ' + state.status);
  assert(typeof hint === 'string' && hint.length > 0, 'hint required');
  const next = { ...state, status: 'retargeted', generation: state.generation + 1, chosen: null, hint,
    waitingObserve: null, pauseReason: null, resumeStatus: null, endReason: null };
  return withHistory(next, 'retargeted', { generation: next.generation, yaw: state.lastYaw, hint });
}

export function pause(state, reason = 'interrupted') {
  assert(ACTIVE.has(state.status), 'pause only in active task');
  return withHistory({ ...state, status: 'paused', resumeStatus: state.status, pauseReason: reason }, 'paused', { reason, from: state.status });
}

export function resume(state) {
  assert(state.status === 'paused', 'resume only from paused');
  return withHistory({ ...state, status: state.resumeStatus, pauseReason: null }, 'resumed', { to: state.resumeStatus });
}

// 用户说「都不是/继续找」：放过当前候选，从原 cursor 接着走；search 路线不重排、不自动回到起点。
export function continueScan(state) {
  assert(['awaiting_choice', 'locked', 'needs_decision'].includes(state.status), 'continueScan not applicable in ' + state.status);
  let next = { ...state, status: 'scanning', chosen: null, hint: null, waitingObserve: null, endReason: null,
    history: [...state.history, { seq: state.seq, type: 'continue_scan', cursor: state.cursor }], seq: state.seq + 1 };
  if (next.cursor >= next.waypoints.length) next = { ...next, status: 'done', endReason: 'scan_exhausted' };
  return next;
}

// 明确取消：停止后续动作，不自动回位、不续跑；终态不可再被 resume/retarget 复活。
export function cancel(state, reason = 'cancelled') {
  if (TERMINAL.has(state.status)) return state;
  const next = { ...state, status: 'cancelled', endReason: reason, waitingObserve: null, pauseReason: null, resumeStatus: null };
  return withHistory(next, 'cancelled', { reason, lastYaw: state.lastYaw, autoReturn: false });
}
