// gaze.js — 卡卡「眼神先行 / 两种观看」的离线参考模型（2026-12-23，阶段 2 第一版）。
//
// 只描述「屏幕瞳孔该指向哪里」这一个决定，不驱动硬件、不读写设备。World 层未来按它决定
// 何时只动眼睛（glance）、何时提示转头（找出下一步 yaw 由 arm 侧另行规划）。当前固件只有
// 整段 EAF 表情（coo_idle.eaf 自带 0.28–0.40 右瞥、0.56–0.68 左瞥），无法在运行时单独改瞳孔，
// 所以本模块是待固件提供瞳孔偏移接口后可直接接入的契约与测试雏形；未接入 vision.js/world.js。
//
// 坐标：屏幕像素，+x 向屏幕右侧（与 draw_coo.py 的 gaze=(gx,gy) 一致），±3 px 是现有
// 表情素材用过的最大瞳孔位移（coo_idle ±3/0、coo_think +3/−3、coo_sad 0/+3）。
// 优先级：显式注视 fixation > 寻找提示 search > 自主轻瞥 autonomous > 静息 rest。

export const PUPIL_LIMIT = Object.freeze({ x: 3, y: 3 });

// 自主轻瞥：照抄 coo_idle.eaf 的 3.0 s 循环相位（36 帧 @12 fps）。
export const AUTONOMOUS = Object.freeze({
  periodMs: 3000,
  glances: Object.freeze([
    Object.freeze({ name: 'right', startMs: 840, endMs: 1200, offset: Object.freeze({ x: 3, y: 0 }) }),
    Object.freeze({ name: 'left', startMs: 1680, endMs: 2040, offset: Object.freeze({ x: -3, y: 0 }) }),
  ]),
});

export function clampPupil(offset) {
  const x = Number.isFinite(offset?.x) ? offset.x : 0;
  const y = Number.isFinite(offset?.y) ? offset.y : 0;
  return {
    x: Math.max(-PUPIL_LIMIT.x, Math.min(PUPIL_LIMIT.x, Math.round(x))),
    y: Math.max(-PUPIL_LIMIT.y, Math.min(PUPIL_LIMIT.y, Math.round(y))),
  };
}

function autonomousAt(nowMs) {
  const phase = ((nowMs % AUTONOMOUS.periodMs) + AUTONOMOUS.periodMs) % AUTONOMOUS.periodMs;
  for (const glance of AUTONOMOUS.glances) {
    if (phase >= glance.startMs && phase < glance.endMs) return glance;
  }
  return null;
}

export class GazeController {
  #fixation = null;
  #search = null;
  #quiet = false;

  constructor({ quiet = false } = {}) {
    this.#quiet = !!quiet;
  }

  get fixated() { return this.#fixation !== null; }
  get searching() { return this.#search !== null; }
  get quiet() { return this.#quiet; }

  // 找到/选定一个目标：瞳孔停在目标偏移（钳到 ±3 px），并压制自主轻瞥直到 release()。
  fixate(target) {
    if (target == null) { this.#fixation = null; return; }
    this.#fixation = clampPupil(target);
  }

  // 目标离开/本轮结束：解除注视，自主轻瞥按当前时刻的相位恢复（不重新起算周期）。
  release() { this.#fixation = null; }

  // 搜索中的眼睛先行提示：只允许 left/right；不动就是 null。不会被自主轻瞥覆盖。
  search(direction) {
    if (direction == null) { this.#search = null; return; }
    if (direction !== 'left' && direction !== 'right') throw new TypeError('search direction must be left, right or null');
    this.#search = { x: direction === 'left' ? -PUPIL_LIMIT.x : PUPIL_LIMIT.x, y: 0 };
  }
  clearSearch() { this.#search = null; }

  // 陪我工作：低打扰时关掉自主左右看，但不影响显式注视/搜索。
  setQuiet(quiet) { this.#quiet = !!quiet; }

  // 纯查询：给定时刻（单调毫秒）下瞳孔去向与来源。
  tick(nowMs) {
    if (!Number.isFinite(nowMs)) throw new TypeError('nowMs must be a finite number');
    if (this.#fixation) {
      return { pupil: { ...this.#fixation }, source: 'fixation', fixated: true, searching: false, scanning: false };
    }
    if (this.#search) {
      return { pupil: { ...this.#search }, source: 'search', fixated: false, searching: true, scanning: false };
    }
    if (!this.#quiet) {
      const glance = autonomousAt(nowMs);
      if (glance) {
        return { pupil: { ...glance.offset }, source: 'autonomous', fixated: false, searching: false, scanning: true };
      }
    }
    return { pupil: { x: 0, y: 0 }, source: 'rest', fixated: false, searching: false, scanning: false };
  }
}
