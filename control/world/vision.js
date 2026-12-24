// One Cortico call, one LAN handshake. Only the yaw target is ever written.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createFindTask, nextFindAction, onWaypointDone, onFrame, retarget as retargetFind,
  pause as pauseFind, resume as resumeFind, continueScan as continueFind, cancel as cancelFind } from './findtask.js';

const detector = fileURLToPath(new URL('./face_hint.py', import.meta.url));
const RAD = Math.PI / 180;
const AXES = ['x', 'y', 'z', 'roll', 'pitch', 'yaw'];
const MAX_STEP = 24; // degrees per target; body uses two steps on each side
// 2026-12-22 阶段②：设备 take_photo 改为异步 accepted+view；一次取景最多等终态这么久（ticket 预约后 8 s 过期，
// 但设备上传通常 0.3–0.7 s；这里给慢 WiFi 留余量，超时按失败返回、不自动重试）。
export const CAPTURE_STATUS_TIMEOUT_MS = 6000;
const CAPTURE_POLL_MS = 120;

// Short-term target memory (K7). First-version candidate values, not tuned on real camera frames.
export const TRACK_MAX_AGE_S = 6.0; // max (t - track.t) in seconds; t is face_hint.py's time.monotonic()
export const TRACK_MIN_IOU = 0.3; // min IoU between a new candidate box and the previous track box

// Intersection over union of two pixel boxes {x, y, w, h}. 0 when they do not overlap.
export function boxIoU(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

// One pure tracking step: previous state -> next state and the per-frame record.
// prev: {box:{x,y,w,h}, t, yaw, hits} | null; candidates: [{x,y,w,h}]; t: monotonic seconds | null.
// With several candidates the best-IoU one (first on ties) is compared and kept. yaw is stored for
// context only: the match decision is age + IoU, as specified. t === null means the detector gave
// no sample time (legacy bare-count line): the answer is unknown and the state is left untouched.
export function stepTrack(prev, candidates, t, yaw) {
  const unknown = { matched: null, age_s: null, iou: null, stale: false };
  if (!Number.isFinite(t)) return { state: prev, track: unknown };
  const boxes = (Array.isArray(candidates) ? candidates : [])
    .map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h }));
  if (!boxes.length) {
    if (!prev) return { state: null, track: unknown };
    const age = t - prev.t;
    const stale = !(age >= 0 && age <= TRACK_MAX_AGE_S);
    // No candidate: keep the old track (and its box) until it expires, then forget it.
    return { state: stale ? null : prev, track: { matched: null, age_s: age, iou: null, stale } };
  }
  if (!prev) {
    return { state: { box: boxes[0], t, yaw, hits: 1 },
      track: { matched: false, age_s: null, iou: null, stale: false } };
  }
  let best = boxes[0], bestIou = boxIoU(prev.box, boxes[0]);
  for (const b of boxes.slice(1)) {
    const v = boxIoU(prev.box, b);
    if (v > bestIou) { best = b; bestIou = v; }
  }
  const age = t - prev.t;
  const fresh = age >= 0 && age <= TRACK_MAX_AGE_S;
  const matched = fresh && bestIou >= TRACK_MIN_IOU;
  return { state: { box: best, t, yaw, hits: matched ? prev.hits + 1 : 1 },
    track: { matched, age_s: age, iou: bestIou, stale: !fresh } };
}

// Parse one detector line: {"count":N,"boxes":[[x,y,w,h],...],"t":seconds}.
// A legacy bare-count line is still accepted, without boxes or timestamp.
// Any other shape (or an "error" line) is rejected instead of guessed at.
export function parseHint(line) {
  const text = String(line).trim();
  if (/^\d+$/.test(text)) return { count: Number(text), boxes: [], t: null };
  let msg;
  try { msg = JSON.parse(text); } catch { throw new Error('本地人脸检测回执无法解析'); }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('本地人脸检测回执格式不符');
  if (msg.error) throw new Error('本地人脸检测不可用或图片无法解码');
  const { count, boxes, t } = msg;
  if (!Number.isInteger(count) || count < 0 || !Array.isArray(boxes) || boxes.length !== count ||
      !Number.isFinite(t) || t < 0)
    throw new Error('本地人脸检测回执格式不符');
  const normalized = boxes.map(b => {
    if (!Array.isArray(b) || b.length !== 4 || !b.every(v => Number.isInteger(v) && v >= 0) || b[2] <= 0 || b[3] <= 0)
      throw new Error('本地人脸检测候选框无效');
    return [b[0], b[1], b[2], b[3]];
  });
  return { count, boxes: normalized, t };
}

// Accept a parsed hint, or a bare integer from an older/custom detector.
function readHint(value) {
  if (Number.isInteger(value) && value >= 0) return { count: value, candidates: [], t: null };
  if (!value || typeof value !== 'object') return null;
  const { count, t } = value;
  const raw = Array.isArray(value.candidates) ? value.candidates
    : Array.isArray(value.boxes) ? value.boxes.map(b => Array.isArray(b) ? { x: b[0], y: b[1], w: b[2], h: b[3] } : b)
      : null;
  if (!Number.isInteger(count) || count < 0 || !raw || raw.length !== count) return null;
  if (t !== null && t !== undefined && (!Number.isFinite(t) || t < 0)) return null;
  const candidates = [];
  for (const b of raw) {
    if (!b || ![b.x, b.y, b.w, b.h].every(v => Number.isInteger(v) && v >= 0) || b.w <= 0 || b.h <= 0) return null;
    candidates.push({ x: b.x, y: b.y, w: b.w, h: b.h });
  }
  return { count, candidates, t: t ?? null };
}

// Load OpenCV once, in parallel with the first device reads. No background service.
export function startDetector(signal) {
  const child = spawn('python', ['-B', '-P', detector], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  const exited = new AbortController();
  const closed = () => exited.abort();
  child.once('error', closed);
  child.once('exit', closed);
  child.stdin.on('error', closed);
  lines.on('error', closed);
  return {
    async detect(bytes) {
      let line;
      try {
        const stop = AbortSignal.any([signal, exited.signal, AbortSignal.timeout(2000)]);
        stop.throwIfAborted();
        const response = once(lines, 'line', { signal: stop });
        child.stdin.write(bytes.toString('base64') + '\n');
        [line] = await response;
      } catch {}
      if (typeof line !== 'string') throw new Error('本地人脸检测不可用或图片无法解码');
      return parseHint(line);
    },
    close() { lines.close(); child.kill(); },
  };
}

async function capture(client, gateway, signal) {
  async function mailbox(body) {
    signal.throwIfAborted();
    const res = await client.fetchImpl(gateway, {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
    });
    if (!res.ok) throw new Error('本机相机通道不可用或忙（HTTP ' + res.status + '）');
    return res;
  }

  const { ticket } = await (await mailbox({ device_id: client.deviceId })).json();
  if (typeof ticket !== 'string' || !/^[a-f0-9]{32}$/.test(ticket)) throw new Error('没有取得本轮取景编号');
  const question = 'coo-frame:' + ticket;
  const receipt = await client.callTool('self.camera.take_photo', { question });
  if (receipt.failed) throw new Error('拍照失败：' + receipt.text.slice(0, 100));
  let ack;
  try { ack = JSON.parse(receipt.text); } catch { throw new Error('拍照回执无法解析：' + receipt.text.slice(0, 100)); }
  if (ack?.accepted !== true) {
    throw new Error(ack?.busy ? '设备正在取景中，请稍后再试' :
      '拍照未被受理（' + (ack?.error || '未知') + (ack?.code !== undefined ? '，代码 ' + ack.code : '') + '）');
  }
  if (typeof ack.view !== 'string' || !/^v\d+$/.test(ack.view)) throw new Error('拍照回执缺少视图编号');
  // 新契约：编码/上传/读回复在设备 worker；轮询 capture_status 到 done/failed/cancelled。
  // 终态里的 text 是上传回复（coo-frame 流程即 ticket 回显）；必须与本次 view、本次 ticket 都对上才取图。
  const deadline = Date.now() + CAPTURE_STATUS_TIMEOUT_MS;
  let st;
  for (;;) {
    signal.throwIfAborted();
    const r = await client.callTool('self.camera.capture_status', {});
    if (r.failed) throw new Error('取景状态读取失败：' + r.text.slice(0, 100));
    try { st = JSON.parse(r.text); } catch { throw new Error('取景状态无法解析：' + r.text.slice(0, 100)); }
    if (st?.view !== ack.view) throw new Error('取景状态与本次视图不符（' + st?.view + ' ≠ ' + ack.view + '）');
    if (st.state === 'done' || st.state === 'failed' || st.state === 'cancelled') break;
    if (st.state !== 'uploading') throw new Error('取景状态异常：' + st.state);
    if (Date.now() >= deadline) throw new Error('取景超时（设备仍在上传，请勿自动重试）');
    await delay(CAPTURE_POLL_MS, undefined, { signal });
  }
  if (st.state !== 'done' || st.code !== 0)
    throw new Error('取景失败（' + st.state + (st.code ? '，代码 ' + st.code : '') + '）');
  if (st.text !== question) throw new Error('拍照回执与本轮不符');
  const res = await mailbox({ ticket });
  if (res.headers.get('content-type') !== 'image/jpeg') throw new Error('回传的不是照片');
  const jpg = Buffer.from(await res.arrayBuffer());
  signal.throwIfAborted();
  if (jpg.length < 4 || jpg.length > 1024 * 1024 || jpg.readUInt16BE(0) !== 0xffd8 ||
      jpg.readUInt16BE(jpg.length - 2) !== 0xffd9) throw new Error('画面不完整');
  return jpg;
}

function jointDelta(a, b) {
  return Math.max(...a.map((v, i) => Math.abs(v - b[i]))) / RAD;
}

function validAngles(a) {
  return Array.isArray(a) && a.length === 5 && a.every(Number.isFinite);
}

function matches(target, expected) {
  return AXES.every(k => Number.isFinite(target?.[k]) && Math.abs(target[k] - expected[k]) < 0.05);
}

function plan(start, scope, side) {
  const points = [];
  for (const sign of side === 'left' ? [1] : side === 'right' ? [-1] : [1, -1]) {
    const path = [start];
    for (const offset of scope === 'head' ? [20] : [MAX_STEP, 2 * MAX_STEP]) {
      const yaw = Math.max(-150, Math.min(150, start + sign * offset));
      if (Math.abs(yaw - path.at(-1)) < 5) break;
      path.push(yaw);
      points.push({ yaw, observe: true });
    }
    // Return via the same short steps, never swing directly across the whole arc.
    for (const yaw of path.slice(0, -1).reverse()) points.push({ yaw, observe: false });
  }
  return points;
}

// M0（2026-12-23）找人稳定/到位的运行时策略。数值来自 2026-12-23 真机静差谱候选，
// 不是安全限位：yaw 容差只用于“这拍的朝向是否在目标带内”的分类与如实回报；
// 每一步/总预算/回位预算分开；Coo 永远不参与逐轴稳定轮询。
// 可在 World 配置 findPolicy 覆盖（供本地测试或后续标定）；生产默认即本对象。
export const FIND_POLICY = Object.freeze({
  yawReachTolDeg: 3.0,
  feedbackMaxAgeMs: 3500,
  settleEpsDeg: 0.6,
  stableSamples: 3,
  pollMs: 110,
  stepDeadlineMs: 8000,
  budgetMs: 60000,
  cleanupBudgetMs: 20000,
  holdTtlMs: 15000,
  holdRenewMs: 5000,
  holdFadeWaitMs: 1800,
});

// 类型化运行结果：code 供 World/Coo 语义分类；detail 带实际观察值（估计口径见文本）。
class FindStop extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'FindStop';
    this.code = code;
    this.detail = detail;
  }
}

function yawOfPose(p) {
  const y = p?.feedback?.achieved?.yaw;
  return Number.isFinite(y) ? y : null;
}

function validFeedback(p) {
  const f = p?.feedback;
  if (!f || !Array.isArray(f.seq) || f.seq.length !== 5 ||
      !f.seq.every(v => Number.isInteger(v) && v >= 0)) return false;
  if (!Array.isArray(f.age_ms) || f.age_ms.length !== 5 ||
      !f.age_ms.every(v => v === null || (Number.isFinite(v) && v >= 0))) return false;
  if (!Array.isArray(f.pos) || f.pos.length !== 5 || !f.pos.every(Number.isFinite)) return false;
  return Number.isFinite(f?.achieved?.yaw);
}

// 每轴只用命令后 seq 前进的新样本判稳：旧 seq 的重复读数不计数、不算第二次确认。
// 同时维护每轴当前反馈年龄；任一新样本变化超过 eps 即把该轴连续稳定计数重置为 1。
export class FreshStability {
  constructor(policy, prePose) {
    this.policy = policy;
    this.seenSeq = prePose.feedback.seq.slice();
    this.lastRad = prePose.angles.slice();
    this.streak = [0, 0, 0, 0, 0];
    this.updates = [0, 0, 0, 0, 0];
    this.everFresh = false;
    this.anyFreshThisPoll = false;
    this.allCurrent = false;
    this.lastAngles = prePose.angles.slice();
    this.lastFeedback = prePose.feedback;
  }

  update(p) {
    const fb = p.feedback;
    let anyFresh = false;
    let allCurrent = true;
    for (let i = 0; i < 5; i++) {
      const seq = fb.seq[i];
      const age = fb.age_ms[i];
      const current = Number.isFinite(age) && age <= this.policy.feedbackMaxAgeMs;
      if (!current) allCurrent = false;
      // 只有命令后出现的新 seq 才算新反馈；age 未知/超龄的读数不作为证据。
      if (seq < this.seenSeq[i])
        throw new FindStop('feedback_stale', '舵机反馈序号回退，不能确认本轮动作', { feedback_current: false });
      if (seq > this.seenSeq[i] && current) {
        this.seenSeq[i] = seq;
        this.updates[i] += 1;
        anyFresh = true;
        const deltaDeg = Math.abs(p.angles[i] - this.lastRad[i]) * 180 / Math.PI;
        if (this.streak[i] > 0 && deltaDeg <= this.policy.settleEpsDeg) {
          this.streak[i] += 1;
        } else {
          this.streak[i] = 1;
        }
        this.lastRad[i] = p.angles[i];
      }
      // seq 已经改变但 age 仍不可用：保持 not current，等后续有效样本；不推进 seenSeq。
    }
    this.anyFreshThisPoll = anyFresh;
    this.everFresh ||= anyFresh;
    this.allCurrent = allCurrent;
    this.lastAngles = p.angles.slice();
    this.lastFeedback = fb;
    const stable = allCurrent && this.streak.every(v => v >= this.policy.stableSamples);
    return { stable, allCurrent, anyFresh };
  }

  summary() {
    return {
      stable: this.allCurrent && this.streak.every(v => v >= this.policy.stableSamples),
      all_current: this.allCurrent,
      any_fresh: this.everFresh,
      updates: this.updates.slice(),
      streak: this.streak.slice(),
      max_age_ms: Math.max(...this.lastFeedback.age_ms.map(v => Number.isFinite(v) ? v : 1e9)),
    };
  }
}

export async function observe({ client, gateway, signal, find, question, detect, track, findTask, policy }) {
  // 2026-12-23 阶段 3b：find 走任务化状态机（findtask.js），原地 look 仍走下方旧路径。
  if (find) return observeFind({ client, gateway, signal, find, detect, track, findTask, policy });
  const blobs = [];
  const frames = [];
  let worker;
  let sent = false;
  let lastYaw;
  const arm = async (op, args = {}) => {
    signal.throwIfAborted();
    const r = await client.callTool('self.arm.' + op, args);
    signal.throwIfAborted();
    if (r.failed) throw new Error(op + ' 被拒绝：' + r.text.slice(0, 100));
    if (op === 'teach_status' || op === 'move_to') return r.text;
    try { return JSON.parse(r.text); } catch { throw new Error(op + ' 回执无法解析'); }
  };
  const pose = async () => {
    const p = await arm('get_pose');
    if (p?.calibrate_mode !== 0 || p.fb_valid !== true || !validAngles(p.angles) ||
        !AXES.every(k => Number.isFinite(p.targets?.[k])) || typeof p.mode !== 'string' || !Number.isFinite(p.ik?.w_pct))
      throw new Error('标定中或缺少有效舵机反馈');
    return p;
  };
  try {
    const steps = [{ name: 'self.camera.take_photo', args: { question: 'coo-frame:' + '0'.repeat(32) } },
      { name: 'self.camera.capture_status', args: {} }];
    if (find) steps.push(
      { name: 'self.arm.get_pose', args: {} }, { name: 'self.arm.teach_status', args: {} },
      { name: 'self.arm.solve', args: { yaw: 0 } },
      { name: 'self.arm.move_to', args: { yaw: 0, strict: true } });
    await client.preflight(steps);
    if (!find) {
      const bytes = await capture(client, gateway, signal);
      return { text: '本次原地取景。请看附件回答，不可见就说明。' + (question ? '问题：' + question : ''),
        blobs: [{ bytes, mime: 'image/jpeg', name: 'kaka.jpg', fallbackText: '卡卡本次取景，文字不含画面内容' }] };
    }

    if (!detect) {
      worker = startDetector(signal);
      detect = worker.detect;
    }
    const ensureIdle = async () => {
      if (!(await arm('teach_status')).startsWith('示教空闲')) throw new Error('示教非空闲');
    };
    await ensureIdle();
    const initial = await pose();
    const start = Math.round(initial.targets.yaw);
    if (Math.abs(start) > 150 || Math.abs(start - initial.targets.yaw) > 0.05 ||
        initial.ik_ok !== true || initial.ik.saturated_mask !== 0)
      throw new Error('起始姿态不稳定或已到关节限位');
    lastYaw = start;
    const expected = yaw => ({ ...initial.targets, yaw });
    const unchanged = (p, yaw) => {
      if (!matches(p.targets, expected(yaw)) || p.mode !== initial.mode || p.ik.w_pct !== initial.ik.w_pct)
        throw new Error('目标或求解模式已被更改');
    };
    const look = async yaw => {
      const bytes = await capture(client, gateway, signal);
      const label = yaw === start ? '起始方向' : (yaw > start ? '左' : '右') + Math.abs(yaw - start) + '°';
      blobs.push({ bytes, mime: 'image/jpeg', name: 'kaka-' + blobs.length + '.jpg',
        fallbackText: label + '，目标 yaw=' + yaw + '°；未提供图像时不要推断画面' });
      const hint = readHint(await detect(bytes, signal));
      signal.throwIfAborted();
      if (!hint) throw new Error('本地人脸检测无结果');
      const step = stepTrack(track?.get?.() ?? null, hint.candidates, hint.t, yaw);
      track?.set?.(step.state);
      frames.push({ yaw, count: hint.count, candidates: hint.candidates, t: hint.t, track: step.track });
      if (!hint.count) return null;
      unchanged(await pose(), yaw);
      return { text: label + '有 ' + hint.count + ' 个疑似正脸，已停止继续搜索。看末张附件核对；不能确认身份，多人时询问用户。',
        blobs, candidates: hint.candidates, t: hint.t, frames, track: step.track };
    };
    const here = await look(start);
    if (here) return here;

    const path = plan(start, find.scope, find.side);
    if (!path.length) throw new Error('所选方向已接近转动边界');
    for (const { yaw, observe } of path) {
      await ensureIdle();
      const predicted = await arm('solve', { yaw });
      const current = await pose();
      unchanged(current, lastYaw);
      if (current.ik_ok !== true || current.ik.saturated_mask !== 0 || predicted?.ok !== true ||
          predicted.mode !== initial.mode || !matches(predicted.target, expected(yaw)) ||
          predicted.saturated_mask !== 0 || !Number.isFinite(predicted.ori_err_rad) ||
          predicted.ori_err_rad < 0 || predicted.ori_err_rad > 0.05 ||
          !validAngles(predicted.angles) || jointDelta(predicted.angles, current.angles) > MAX_STEP + 6)
        throw new Error('试算不可达、接近限位或关节步幅过大');

      sent = true;
      if (await arm('move_to', { yaw, strict: true }) !== 'true') throw new Error('没有明确的移动回执');
      // A target echo is not arrival. Require two close, stable feedback samples.
      let prior;
      const deadline = performance.now() + 2200;
      for (;;) {
        await delay(110, undefined, { signal });
        const p = await pose();
        unchanged(p, yaw);
        if (performance.now() > deadline) throw new Error('等待舵机稳定超时');
        const close = p.ik_ok === true && p.ik.saturated_mask === 0 && jointDelta(p.angles, predicted.angles) <= 4;
        if (close && prior && jointDelta(p.angles, prior) <= 1.5) break;
        prior = close ? p.angles : null;
      }
      lastYaw = yaw;
      if (observe) {
        const hit = await look(yaw);
        if (hit) return hit;
      }
    }
    return { text: '已回到起始朝向。' + blobs.length + ' 个视角未检出正脸，不等于没人。请看附件；不确定就问用户在哪边，不要自动再转。',
      blobs, candidates: [], t: frames.at(-1)?.t ?? null, frames };
  } catch (err) {
    const reason = signal.aborted ? (signal.reason?.name === 'TimeoutError' ? '超时' : '已取消') : err.message;
    const progress = sent ? '已发动作不能撤回，未自动回位；最后确认的目标 yaw=' + lastYaw + '°。' : '未发送移动。';
    return { failed: true, text: (find ? '找人中断：' : '取景失败：') + reason + '。' + progress + '请勿自动重试。',
      ...(find ? { frames } : {}) };
  } finally {
    worker?.close();
  }
}

// ===========================================================================
// 2026-12-23 阶段 3b · 找人任务化（findtask.js 接入）
// 每次 find 调用的 blobs/frames 只含本次调用取得的；任务进度/候选轮次/最后确认 yaw 存
// World 实例的 _findTask（内存，不持久化）。op 省略/start = 新任务；continue/retarget/
// cancel/status 操作同一任务。安全：continue/retarget 先只读校验当前姿态仍等于任务最后
// 确认的 lastYaw 且模式/目标未被改动，否则拒绝；中途失败只 pause（不自动续跑）；cancel
// 只改任务记录、不发任何设备调用、不自动回位。不识别身份、不把 matched 当身份。
// ===========================================================================
let findTaskSeq = 0;

function newFindTaskId() {
  findTaskSeq += 1;
  return 'find-' + Date.now().toString(36) + '-' + findTaskSeq;
}

function findTaskSummary(t) {
  if (!t) return null;
  return {
    id: t.id, status: t.status, scope: t.scope, side: t.side, startYaw: t.startYaw, lastYaw: t.lastYaw,
    cursor: t.cursor, waypoints: t.waypoints.length, generation: t.generation, hint: t.hint,
    waitingObserve: t.waitingObserve, endReason: t.endReason, autoReturned: t.autoReturned === true,
    chosen: t.chosen ? { yaw: t.chosen.yaw, generation: t.chosen.generation } : null,
  };
}

function findTaskLine(t) {
  return ' 任务 ' + t.id + ' 状态 ' + t.status + '。';
}

async function observeFind({ client, gateway, signal, find, detect, track, findTask, policy: policyIn }) {
  const store = findTask ?? { get: () => null, set: () => {} };
  const op = find.op ?? 'start';
  const policy = { ...FIND_POLICY, ...(policyIn || {}) };
  const blobs = [];
  const frames = [];
  let worker;
  let sent = false;
  let task = null;
  let baseline = null;
  let baselineMode = null;
  let start = null;
  let commandedYaw = null;
  let currentObserved = null;
  let lastPose = null;
  let holdOn = false;
  let holdRenewAt = 0;
  let scanDeadline = null;
  let holdRelease = async () => {};
  let returnToRest = async () => { throw new Error('return not ready'); };

  if (op === 'status') {
    const cur = store.get?.();
    if (!cur) return { text: '当前没有找人任务记录（任务只存在本 World 实例内存中）。' };
    const s = findTaskSummary(cur);
    return { text: '找人任务 ' + s.id + '：状态 ' + s.status + '，范围 ' + s.scope + (s.side ? '/' + s.side : '') +
      '，起始 yaw=' + s.startYaw + '°，最后确认 yaw=' + s.lastYaw + '°，已走 ' + s.cursor + '/' + s.waypoints + ' 段，候选轮次 ' + s.generation + (s.hint ? '，新目标提示：' + s.hint : '') +
      (s.autoReturned ? '，曾因超时自动回位（旧计划需重新 start）' : '') +
      (s.endReason ? '，结束原因 ' + s.endReason : '') + '。只读查询，未发设备动作。', task: s };
  }
  if (op === 'cancel') {
    const cur = store.get?.();
    if (!cur) return { text: '当前没有找人任务，无需取消；未发设备动作。' };
    if (cur.status === 'done' || cur.status === 'cancelled') {
      return { text: '找人任务已结束（' + cur.status + '），无需取消；最后确认 yaw=' + cur.lastYaw + '°。未自动回位。', task: findTaskSummary(cur) };
    }
    const next = cancelFind(cur, 'user_cancel');
    store.set?.(next);
    return { text: '已取消找人任务 ' + next.id + '：不再下发后续步骤，未自动回位（最后确认 yaw=' + next.lastYaw + '°）；已发动作不能撤回。', task: findTaskSummary(next) };
  }
  if (op === 'continue' || op === 'retarget') {
    const cur = store.get?.();
    if (!cur) {
      return { failed: true, text: (op === 'continue' ? '没有可继续的找人任务' : '没有可换目标的找人任务') + '，请用 rig_arm_find {scope:"head"|"body"} 重新开始。未发设备动作。' };
    }
    if (cur.autoReturned) {
      return { failed: true, text: '该任务已因超时自动回到起始朝向；旧计划不可继续（请重新 op=start，或先用 rig_arm_look/状态核对）。未发设备动作。', task: findTaskSummary(cur), returnedToRest: true };
    }
    if (cur.status === 'done' || cur.status === 'cancelled') {
      return { failed: true, text: '找人任务已结束（' + cur.status + '），不能 ' + op + '；请重新开始。最后确认 yaw=' + cur.lastYaw + '°。未自动回位。', task: findTaskSummary(cur) };
    }
    if (op === 'retarget') {
      if (typeof find.hint !== 'string' || !find.hint.trim()) return { failed: true, text: 'op=retarget 需要非空 hint（用户改成要看的对象/提示）。未发设备动作。', task: findTaskSummary(cur) };
      task = retargetFind(cur, find.hint.trim());
    } else {
      let t = cur;
      if (t.status === 'paused') t = resumeFind(t);
      if (['awaiting_choice', 'locked', 'needs_decision'].includes(t.status)) t = continueFind(t);
      if (!['scanning', 'retargeted'].includes(t.status)) {
        return { failed: true, text: '找人任务状态 ' + t.status + ' 不能继续；请重新开始。未发设备动作。', task: findTaskSummary(t) };
      }
      task = t;
    }
    store.set?.(task);
  } else if (op !== 'start') {
    return { failed: true, text: '不支持的 find op：' + op + '。未发设备动作。' };
  }

  try {
    if (!detect) {
      worker = startDetector(signal);
      detect = worker.detect;
    }
    const steps = [
      { name: 'self.camera.take_photo', args: { question: 'coo-frame:' + '0'.repeat(32) } },
      { name: 'self.camera.capture_status', args: {} },
      { name: 'self.arm.get_pose', args: {} }, { name: 'self.arm.teach_status', args: {} },
      { name: 'self.arm.solve', args: { yaw: 0 } },
      { name: 'self.arm.move_to', args: { yaw: 0, strict: true } },
      { name: 'self.arm.motion_hold', args: { active: 0, ttl_ms: 1000 } },
    ];
    await client.preflight(steps);

    const arm = async (name, args = {}) => {
      signal.throwIfAborted();
      const r = await client.callTool('self.arm.' + name, args);
      signal.throwIfAborted();
      if (r.failed) throw new Error(name + ' 被拒绝：' + r.text.slice(0, 100));
      if (name === 'teach_status' || name === 'move_to') return r.text;
      try { return JSON.parse(r.text); } catch { throw new Error(name + ' 回执无法解析'); }
    };
    const pose = async ({ settling = false } = {}) => {
      const p = await arm('get_pose');
      if (!p || typeof p !== 'object') throw new FindStop('feedback_invalid', '姿态回执不是对象');
      if (!p.feedback) throw new FindStop('feedback_unavailable', '固件未提供每轴反馈序号/年龄（需要 M0 固件）');
      if (p.calibrate_mode !== 0 || p.fb_valid !== true || !validAngles(p.angles) ||
          !AXES.every(k => Number.isFinite(p.targets?.[k])) || typeof p.mode !== 'string' || !Number.isFinite(p.ik?.w_pct))
        throw new FindStop('feedback_invalid', '标定中或缺少有效舵机反馈');
      if (!validFeedback(p)) throw new FindStop('feedback_invalid', '反馈元数据或 achieved 缺失/格式不符');
      // 只有等停稳的轮询可等待下一帧。建立基线和发令前须立即确认五轴都有效。
      if (!settling && p.feedback.age_ms.some(age => age === null || age > policy.feedbackMaxAgeMs))
        throw new FindStop('feedback_stale', '舵机反馈年龄未知或超龄，不能确认当前姿态', { feedback_current: false });
      return p;
    };
    const ensureIdle = async () => {
      if (!(await arm('teach_status')).startsWith('示教空闲')) throw new FindStop('teach_busy', '示教非空闲');
    };
    const expected = yaw => ({ ...baseline.targets, yaw });
    const unchanged = (p, yaw) => {
      if (!matches(p.targets, expected(yaw)) || p.mode !== baseline.mode || p.ik.w_pct !== baseline.w_pct)
        throw new FindStop('target_changed', '目标或求解模式已被更改', { expectedYawDeg: yaw, targets: p.targets, mode: p.mode });
    };
    const holdStartOrRenew = async () => {
      signal.throwIfAborted();
      if (!holdOn || Date.now() >= holdRenewAt) {
        const r = await arm('motion_hold', { active: 1, ttl_ms: policy.holdTtlMs });
        if (!r || r.ok !== true || r.held !== true)
          throw new FindStop('hold_refused', '原生 overlay hold 未生效：' + JSON.stringify(r).slice(0, 120));
        if (!holdOn) {
          holdOn = true;
          await delay(policy.holdFadeWaitMs, undefined, { signal });
        }
        holdRenewAt = Date.now() + Math.max(1000, policy.holdTtlMs - policy.holdRenewMs);
      }
    };
    holdRelease = async () => {
      if (!holdOn) return;
      try { await arm('motion_hold', { active: 0, ttl_ms: 1000 }); } catch { /* external abort: TTL expires */ }
      holdOn = false;
    };

    // 去程与回位共用发令门。hold 首次淡出约 1.8 秒，不能沿用淡出前的姿态或 seq。
    const sendAndSettle = async (targetYaw, { deadlineMs, enforceGlobal, wallDeadline = null }) => {
      await holdStartOrRenew();
      const predicted = await arm('solve', { yaw: targetYaw });
      await ensureIdle();
      const prePose = await pose();
      unchanged(prePose, commandedYaw);
      if (prePose.ik_ok !== true || prePose.ik.saturated_mask !== 0 || predicted?.ok !== true ||
          predicted.mode !== baseline.mode || !matches(predicted.target, expected(targetYaw)) ||
          predicted.saturated_mask !== 0 || !Number.isFinite(predicted.ori_err_rad) ||
          predicted.ori_err_rad < 0 || predicted.ori_err_rad > 0.05 ||
          !validAngles(predicted.angles) || jointDelta(predicted.angles, prePose.angles) > MAX_STEP + 6)
        throw new FindStop('ik_refused', '试算目标不符、不可达、接近限位或关节步幅过大');
      if (enforceGlobal && Date.now() >= scanDeadline)
        throw new FindStop('budget_timeout', '扫描总预算到，未发送下一步', { feedback_current: true });
      if (wallDeadline !== null && Date.now() >= wallDeadline)
        throw new FindStop('return_incomplete', '回位预算到，未发送下一步');
      const tracker = new FreshStability(policy, prePose);
      sent = true;
      const receipt = await arm('move_to', { yaw: targetYaw, strict: true });
      if (receipt !== 'true') throw new FindStop('move_refused', '没有明确的移动回执');
      commandedYaw = targetYaw;
      const localDeadline = performance.now() + deadlineMs;
      for (;;) {
        await delay(policy.pollMs, undefined, { signal });
        await holdStartOrRenew();
        const p = await pose({ settling: true });
        lastPose = p;
        unchanged(p, targetYaw);
        const st = tracker.update(p);
        const actual = yawOfPose(p);
        const ikGood = p.ik_ok === true && p.ik.saturated_mask === 0;
        if (st.stable && ikGood && Math.abs(actual - targetYaw) <= policy.yawReachTolDeg) {
          return { targetYawDeg: targetYaw, observedYawDeg: actual, yawErrorDeg: actual - targetYaw,
            settled: true, reached: true, tracker: tracker.summary(), sampleSeq: p.feedback.seq.slice() };
        }
        // 超时时仅部分轴更新，或仍有旧反馈，均不能作为回位依据。
        const currentAndFresh = st.allCurrent && tracker.updates.every(n => n > 0);
        if (enforceGlobal && Date.now() >= scanDeadline) {
          throw new FindStop('budget_timeout', '扫描总预算到', { targetYawDeg: targetYaw, observedYawDeg: actual,
            yawErrorDeg: actual - targetYaw, settled: st.stable && ikGood, reached: false,
            feedback_current: currentAndFresh, tracker: tracker.summary() });
        }
        if (st.stable && ikGood) {
          throw new FindStop('settled_short', '已停稳但实际朝向超出目标容差带', { targetYawDeg: targetYaw,
            observedYawDeg: actual, yawErrorDeg: actual - targetYaw, settled: true, reached: false,
            feedback_current: true, tracker: tracker.summary() });
        }
        if (wallDeadline !== null && Date.now() >= wallDeadline) {
          throw new FindStop('return_incomplete', '回位预算到', { targetYawDeg: targetYaw, observedYawDeg: actual,
            yawErrorDeg: actual - targetYaw, feedback_current: st.allCurrent, tracker: tracker.summary() });
        }
        if (performance.now() > localDeadline) {
          const code = currentAndFresh ? 'motion_timeout' : 'feedback_stale';
          const msg = currentAndFresh ? '等待舵机稳定超时' : (tracker.everFresh ? '反馈部分超龄/陈旧，不能确认停稳' : '命令后未收到新的舵机反馈（反馈陈旧）');
          throw new FindStop(code, msg, { targetYawDeg: targetYaw, observedYawDeg: actual, yawErrorDeg: actual - targetYaw,
            settled: false, reached: false, feedback_current: Boolean(currentAndFresh), tracker: tracker.summary() });
        }
      }
    };

    // 超时类失败的安全回位：沿已走过的角度范围按 ≤24° 步长回到起始 yaw；不拍图、不检测。
    // 预算与扫描分开；外部取消/停止（signal.aborted）从不调用本函数。
    returnToRest = async () => {
      if (signal.aborted) throw new Error('已取消');
      const wallDeadline = Date.now() + policy.cleanupBudgetMs;
      const route = [];
      if (commandedYaw !== task.lastYaw) route.push(task.lastYaw);
      let y = task.lastYaw;
      while (y !== start) {
        const diff = start - y;
        if (Math.abs(diff) <= 24) y = start;
        else y += Math.sign(diff) * 24;
        route.push(y);
      }
      const doneSteps = [];
      for (const yaw of route) {
        if (signal.aborted) throw new Error('已取消');
        if (Date.now() + 250 >= wallDeadline) throw new FindStop('return_incomplete', '回位预算到');
        try {
          const r = await sendAndSettle(yaw, { deadlineMs: policy.stepDeadlineMs, enforceGlobal: false, wallDeadline });
          doneSteps.push({ targetYawDeg: yaw, observedYawDeg: r.observedYawDeg, yawErrorDeg: r.yawErrorDeg });
          currentObserved = r.observedYawDeg;
          task = { ...task, lastYaw: yaw };
          store.set?.(task);
        } catch (e) {
          if (signal.aborted) throw e;
          throw new FindStop('return_incomplete', '回位中断：' + (e?.message || e), { steps: doneSteps });
        }
      }
      return { steps: doneSteps, observedYawDeg: currentObserved };
    };

    scanDeadline = Date.now() + policy.budgetMs;
    await ensureIdle();
    if (op === 'start') {
      const initial = await pose();
      start = Math.round(initial.targets.yaw);
      if (Math.abs(start) > 150 || Math.abs(start - initial.targets.yaw) > 0.05 ||
          initial.ik_ok !== true || initial.ik.saturated_mask !== 0)
        throw new FindStop('start_unstable', '起始姿态不稳定或已到关节限位');
      baseline = { targets: { ...initial.targets }, mode: initial.mode, w_pct: initial.ik.w_pct };
      baselineMode = baseline.mode;
      const waypoints = plan(start, find.scope, find.side);
      task = createFindTask({ id: newFindTaskId(), scope: find.scope, side: find.side ?? null, startYaw: start, waypoints });
      task = { ...task, baseline };
      commandedYaw = start;
      currentObserved = yawOfPose(initial);
      store.set?.(task);
    } else {
      if (!task || !task.baseline || !task.baseline.targets) throw new Error('任务缺少起始姿态基线，不能继续；请重新开始找人');
      start = task.startYaw;
      baseline = task.baseline;
      baselineMode = baseline.mode;
      const current = await pose();
      unchanged(current, task.lastYaw);
      if (current.ik_ok !== true || current.ik.saturated_mask !== 0)
        throw new FindStop('feedback_invalid', '当前姿态不在安全可达状态，请重新开始找人');
      commandedYaw = task.lastYaw;
      currentObserved = yawOfPose(current);
    }

    const look = async (yaw, phase, observedYaw) => {
      const bytes = await capture(client, gateway, signal);
      const label = yaw === start ? '起始方向' : (yaw > start ? '左' : '右') + Math.abs(yaw - start) + '°';
      blobs.push({ bytes, mime: 'image/jpeg', name: 'kaka-' + blobs.length + '.jpg',
        fallbackText: label + '，目标 yaw=' + yaw + '°' + (Number.isFinite(observedYaw) ? '；实测估计 yaw≈' + observedYaw.toFixed(2) + '°' : '') +
          '；未提供图像时不要推断画面' });
      const hint = readHint(await detect(bytes, signal));
      signal.throwIfAborted();
      if (!hint) throw new Error('本地人脸检测无结果');
      const step = stepTrack(track?.get?.() ?? null, hint.candidates, hint.t, yaw);
      track?.set?.(step.state);
      frames.push({ yaw, measured_yaw_deg: Number.isFinite(observedYaw) ? observedYaw : null,
        count: hint.count, candidates: hint.candidates, t: hint.t, track: step.track });
      task = onFrame(task, { yaw, count: hint.count, candidates: hint.candidates, t: hint.t });
      store.set?.(task);
      const common = { targetYawDeg: yaw, observedYawDeg: Number.isFinite(observedYaw) ? observedYaw : null,
        yawErrorDeg: Number.isFinite(observedYaw) ? observedYaw - yaw : null,
        settled: phase === 'waypoint' ? true : null, reached: phase === 'waypoint' ? true : null };
      if (!hint.count) return null;
      const endPose = await pose();
      unchanged(endPose, yaw);
      if (phase === 'retarget') {
        return { text: '已按新目标在' + label + '重新看（第 ' + task.generation + ' 轮）：有 ' + hint.count +
            ' 个疑似正脸。之前的候选已失效；请看末张附件核对是不是这个，不确定就问用户；不能确认身份。' + findTaskLine(task),
          blobs, candidates: hint.candidates, t: hint.t, frames, track: step.track, task: findTaskSummary(task), ...common };
      }
      return { text: label + '有 ' + hint.count + ' 个疑似正脸，已停止继续搜索。看末张附件核对；不能确认身份，多人时询问用户。' +
          (Number.isFinite(observedYaw) ? ' 实测估计 yaw≈' + observedYaw.toFixed(2) + '°。' : '') + findTaskLine(task),
        blobs, candidates: hint.candidates, t: hint.t, frames, track: step.track, task: findTaskSummary(task), ...common };
    };

    for (;;) {
      if (Date.now() >= scanDeadline) throw new FindStop('budget_timeout', '扫描总预算到', {
        targetYawDeg: commandedYaw, observedYawDeg: currentObserved,
        yawErrorDeg: Number.isFinite(commandedYaw) && Number.isFinite(currentObserved) ? currentObserved - commandedYaw : null,
        settled: null, reached: false });
      const action = nextFindAction(task);
      if (!action) break;
      if (action.type === 'observe') {
        const hit = await look(action.yaw, action.phase, currentObserved);
        if (hit) return hit;
        if (op === 'start' && task.status === 'done' && task.waypoints.length === 0) throw new Error('所选方向已接近转动边界');
        continue;
      }
      if (action.type === 'go') {
        const res = await sendAndSettle(action.yaw, { deadlineMs: policy.stepDeadlineMs, enforceGlobal: true });
        task = onWaypointDone(task, action.yaw);
        currentObserved = res.observedYawDeg;
        store.set?.(task);
        continue;
      }
      throw new FindStop('runtime_error', '未知任务动作：' + action.type);
    }

    const common = { targetYawDeg: start, observedYawDeg: currentObserved,
      yawErrorDeg: Number.isFinite(currentObserved) ? currentObserved - start : null,
      settled: true, reached: true, returnedToRest: true, restYawDeg: start };
    if (task.status === 'done') {
      return { text: '已回到起始朝向。' + blobs.length + ' 个视角未检出正脸，不等于没人。请看附件；不确定就问用户在哪边，不要自动再转。' +
          (Number.isFinite(currentObserved) ? ' 回到后实测估计 yaw≈' + currentObserved.toFixed(2) + '°。' : '') + findTaskLine(task),
        blobs, candidates: [], t: frames.at(-1)?.t ?? null, frames, task: findTaskSummary(task), ...common };
    }
    if (task.status === 'needs_decision') {
      return { text: '已在新目标「' + (task.hint || '') + '」下重新看 ' + blobs.length + ' 个视角，未检出正脸（第 ' + task.generation +
          ' 轮候选全部失效）。不自动再转、不自动探近；可 op=continue 继续原路线、op=retarget 换提示再看，或询问用户。' + findTaskLine(task),
        blobs, candidates: [], t: frames.at(-1)?.t ?? null, frames, task: findTaskSummary(task),
        targetYawDeg: task.lastYaw, observedYawDeg: currentObserved, yawErrorDeg: null, settled: null, reached: null, returnedToRest: false };
    }
    return { failed: true, text: '找人任务停在 ' + task.status + '（' + (task.endReason || '？') + '），不会自动续跑。' + findTaskLine(task),
      frames, task: findTaskSummary(task) };
  } catch (err) {
    const aborted = Boolean(signal?.aborted);
    const originalCode = aborted ? 'external_stop'
      : (err instanceof FindStop ? err.code : 'runtime_error');
    let code = originalCode;
    let reason = aborted ? '已取消（外部停止/超时）' : (err?.message || String(err));
    const detail = (err instanceof FindStop && err.detail) ? err.detail : {};
    let target = Number.isFinite(detail.targetYawDeg) ? detail.targetYawDeg : (Number.isFinite(commandedYaw) ? commandedYaw : null);
    const observed = detail.feedback_current === false ? null :
      (Number.isFinite(detail.observedYawDeg) ? detail.observedYawDeg : currentObserved);
    const settled = detail.settled === true ? true : (detail.settled === false ? false : null);
    const reached = detail.reached === true ? true : (detail.reached === false ? false : null);
    let returned = false;
    let returnErr = null;
    let returnSteps = [];
    let autoReturnObserved = null;

    // 没有离开起点或已在尝试回起点时，不报告空路径成功，也不再反向补发动作。
    const returnEligible = !aborted && task && commandedYaw !== start && detail.feedback_current !== false &&
      ['motion_timeout', 'settled_short', 'budget_timeout'].includes(originalCode) &&
      !['done', 'cancelled'].includes(task.status);
    if (returnEligible) {
      try {
        const rr = await returnToRest();
        returned = true;
        returnSteps = rr.steps || [];
        autoReturnObserved = rr.observedYawDeg ?? currentObserved;
        task = { ...task, lastYaw: start, autoReturned: true };
      } catch (re) {
        if (signal.aborted) {
          code = 'external_stop';
          reason = '已取消（外部停止/超时）';
        } else {
          code = 'return_incomplete';
        }
        returnErr = re?.message || String(re);
      }
    }
    if (task && !['done', 'cancelled'].includes(task.status)) {
      try {
        task = pauseFind(task, reason);
        store.set?.(task);
      } catch { /* pause not applicable */ }
    }
    const summary = task ? findTaskSummary(task) : undefined;
    const obsText = Number.isFinite(target) && Number.isFinite(observed)
      ? '目标 yaw=' + target + '°，实测估计 yaw≈' + observed.toFixed(2) + '°（差 ' + (observed - target).toFixed(2) + '°）。'
      : '';
    let statusText;
    if (aborted || code === 'external_stop') {
      statusText = (sent ? '已发动作不能撤回，' : '未发送移动；') + '未自动回位（外部停止）。最后确认 yaw=' + (task?.lastYaw ?? '未知') + '°。';
    } else if (returned) {
      statusText = '已回到起始朝向 yaw=' + start + '°（自动安全回位）。';
    } else if (returnErr) {
      statusText = '自动回位未完成：' + returnErr + '。请人工核实；最后确认 yaw=' + (task?.lastYaw ?? '未知') + '°。';
    } else if (sent) {
      statusText = '已发动作不能撤回，未自动回位；最后确认的目标 yaw=' + (task?.lastYaw ?? '未知') + '°。';
    } else {
      statusText = '未发送移动。';
    }
    return {
      failed: true, code, causeCode: originalCode,
      text: '找人中断：' + reason + '。' + obsText + statusText + '请勿自动重试。' + (task ? ' ' + findTaskLine(task) : ''),
      frames, ...(summary ? { task: summary } : {}),
      targetYawDeg: target, observedYawDeg: observed,
      yawErrorDeg: Number.isFinite(target) && Number.isFinite(observed) ? observed - target : null,
      settled, reached, feedbackCurrent: detail.feedback_current === true ? true : (detail.feedback_current === false ? false : null),
      returnedToRest: returned, restYawDeg: start, ...(returned ? { observedAtRestYawDeg: autoReturnObserved } : {}),
      ...(returnErr ? { returnError: returnErr, returnSteps } : {}),
    };
  } finally {
    await holdRelease();
    worker?.close();
  }
}
