// Cortico API 6: device control and the voice return channel are independent.
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { makeClient, DEFAULT_DEVICE_ID, DEFAULT_MCP_URL, DEFAULT_SECRET } from './mcp.js';
import { observe, FIND_POLICY } from './vision.js';
import { BODY_PRIMITIVE_NAMES, buildBodyManifest, filterBodyManifest, formatBodyIndexText, formatBodyDetailText } from './body.js';
export { McpClient, parseMcpResponse, DEFAULT_DEVICE_ID, DEFAULT_MCP_URL, DEFAULT_SECRET } from './mcp.js';

const id = 'rig-arm';
const label = '卡卡 · RIG-Arm 真机';
const DEFAULT_REPLY_URL = 'http://127.0.0.1:18090/internal/reply';
const REQUEST_ID = '^[0-9a-f]{24}$';
const failure = text => ({ text, failed: true });
const localReply = /^http:\/\/127\.0\.0\.1:\d{1,5}\/internal\/reply$/;
const SHADOW_SCHEMA = 'rig_arm_shadow/v1';
const SHADOW_PUBLICATION_SCHEMA = 'rig_arm_shadow_publication/v1';
const SHADOW_SCRIPT = fileURLToPath(new URL('../rig_arm_3d/shadow.py', import.meta.url));
const SHADOW_PYTHON = process.env.RIG_ARM_SHADOW_PYTHON || 'python';
// Keep publications inside the repository; override with cfg.shadowDir if needed.
const SHADOW_DIR = process.env.RIG_ARM_SHADOW_DIR || fileURLToPath(new URL('../../State/rig-arm-shadow', import.meta.url));
const SHADOW_MCP_URL = 'http://192.168.1.20/mcp';
// Environment prompt (teaching): arm ranges/limits, tool cheat sheet, habits — loaded by Coo's prompt builder.
const ENV_PROMPT = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

const MOVE_FIELDS = [
  ['x', -3, 3, '前后移动（cm），正=向前，负=向后'],
  ['y', -2, 2, '左右移动（cm），正=向左，负=向右'],
  ['z', -5, 5, '上下移动（cm），正=向上，负=向下'],
  ['yaw', -150, 150, '左右旋转（度），正=向左，负=向右；底座云台 joint1 限幅 ±150°'],
  ['pitch', -30, 30, '俯仰旋转（度），正=低头，负=抬头'],
  ['roll', -30, 30, '左右歪头（度），正=向左歪头，负=向右歪头'],
];
const GESTURES = ['stretch', 'apology', 'shy', 'coquetry', 'bow', 'feign_death', 'wag_tail', 'node', 'shake'];
const TEACH_OPS = ['status', 'start', 'stop', 'cancel', 'play'];

function spec(name, description, parameters, tags) {
  return { name, description, parameters, tags };
}

const SPECS = [
  spec('rig_arm_status',
    '查看 RIG-Arm（卡卡）当前状态：音量、屏幕、电池、网络、固件版本、IMU 姿态等。只读，不会让机械臂动作。' +
    '用户问卡卡怎么样、电量多少、在不在线时使用。',
    { type: 'object', properties: {}, additionalProperties: false }, ['read']),
  spec('rig_arm_move',
    '让 RIG-Arm（卡卡）的头部相对移动指定距离/角度（x/y/z 厘米，yaw/pitch/roll 度）。至少传一个字段。' +
    '范围：x -3..3，y -2..2，z -5..5，yaw -150..150（单次增量），pitch -30..30，roll -30..30；正方向：x 向前、y 向左、z 向上、yaw 向左、pitch 低头、roll 向左歪头。' +
    '身子/底座云台 joint1 物理与固件限幅 ±150°，可左右各转 150°，仍不能整圈 360°（总 300°）。' +
    '只在用户明确要求移动时调用；设备一次只能执行一个动作，本工具按顺序逐个调用，设备回执不代表动作已完成，失败不要盲目重试。',
    {
      type: 'object',
      properties: Object.fromEntries(MOVE_FIELDS.map(([k, min, max, d]) => [k, { type: 'integer', minimum: min, maximum: max, description: d }])),
      additionalProperties: false,
    }, ['act']),
  spec('rig_arm_gesture',
    '让 RIG-Arm（卡卡）做一个预设动作：stretch 伸懒腰 / apology 道歉 / shy 害羞 / coquetry 撒娇 / bow 鞠躬 / feign_death 装死 / wag_tail 摇尾巴 / node 点头 / shake 摇头。' +
    '只在用户要求对应动作时调用。',
    { type: 'object', properties: { action: { type: 'string', enum: GESTURES, description: '动作名' } }, required: ['action'], additionalProperties: false }, ['act']),
  spec('rig_arm_teach',
    'RIG-Arm 示教模式：status 查看示教状态与已录帧数；start 进入示教（舵机放松，用户可手把手拖动，单次录制最多 15 秒）；stop 结束示教并回放本次录制；cancel 取消示教并丢弃录制。' +
    '只在用户明确要求示教/教学时调用；进入前确认机械臂周围安全。',
    { type: 'object', properties: { op: { type: 'string', enum: TEACH_OPS, description: '操作' } }, required: ['op'], additionalProperties: false }, ['act']),
  spec('rig_arm_idle_motion',
    '开关 RIG-Arm 空闲微动（待机时轻微晃动）：enable=1 打开，0 关闭。只影响待机微动，不是急停。',
    { type: 'object', properties: { enable: { type: 'integer', enum: [0, 1], description: '1 打开，0 关闭' } }, required: ['enable'], additionalProperties: false }, ['act']),
  spec('rig_arm_volume',
    '设置 RIG-Arm 音量（0–100）。用户要求调大/调小/设置音量时调用。',
    { type: 'object', properties: { volume: { type: 'integer', minimum: 0, maximum: 100, description: '音量 0–100' } }, required: ['volume'], additionalProperties: false }, ['act']),
  spec('kaka_reply',
    '仅回答卡卡语音请求：原样复制事件的 request_id，text 写一两句口语。只回传文字，不代表扬声器已播放。过期或失败不要补发，不要用 pet_say 重复。',
    { type: 'object', properties: {
      request_id: { type: 'string', pattern: REQUEST_ID, description: '本轮语音请求编号，逐字复制' },
      text: { type: 'string', minLength: 1, maxLength: 500 },
    }, required: ['request_id', 'text'], additionalProperties: false }, ['speak']),
];

function validateShadowReport(report) {
  if (!report || report.schema !== SHADOW_SCHEMA || !Array.isArray(report.samples) || !report.summary || typeof report.summary !== 'object')
    throw new Error('影子报告格式无效');
  const s = report.summary;
  for (const key of ['n', 'duration_s', 'max_horizontal_displacement_mm', 'min_margin_deg', 'max_unchanged_s', 'repeated_reads'])
    if (!Number.isFinite(s[key])) throw new Error('影子报告 summary 缺少数值：' + key);
  if (!['J1', 'J2', 'J3', 'J4', 'J5'].includes(s.min_margin_at)) throw new Error('影子报告最紧关节无效');
  if (s.feedback_age_status !== 'unavailable_no_per_axis_sample_metadata') throw new Error('影子报告反馈年龄标记无效');
  if (s.n !== report.samples.length) throw new Error('影子报告样本数与 summary 不一致');
  return report;
}

function runShadowProcess(command, args, { cwd, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      reject(e);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* already gone */ }
      finish(reject, Object.assign(new Error('影子采样已取消'), { code: 'ABORT_ERR' }));
    };
    child.on('error', e => finish(reject, e));
    child.stdout.on('data', d => { stdout = (stdout + d.toString('utf8')).slice(-1000000); });
    child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-200000); });
    child.on('close', (code, sig) => {
      if (code === 0) finish(resolve, { stdout, stderr });
      else {
        const tail = (stderr || stdout || '').trim().slice(-500);
        finish(reject, new Error('影子进程退出 code=' + code + (sig ? ' signal=' + sig : '') + (tail ? '：' + tail : '')));
      }
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(reject, Object.assign(new Error('影子进程超时'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function shadowSummaryText(report, meta) {
  const s = report.summary;
  const kind = meta.source === 'demo' ? '离线演示（模拟，不是实机测量）' : '真机只读采样（不是动作完成证明）';
  const unchanged = s.max_unchanged_s ?? s.max_feedback_age_s;
  return `卡卡 MJCF 影子 · ${kind} · ${meta.publishedAt} 发布：${s.n} 个样本 / ${s.duration_s}s；` +
    '虚拟形态由现实反馈 angles 映射 qpos_mj 后 mj_forward 得到（不是用命令倒推现实）；' +
    `screen_center 最大水平位移 ${s.max_horizontal_displacement_mm} mm；最小余量 ${s.min_margin_deg}°（${s.min_margin_at}）；` +
    `主机侧读数未变化最长 ${unchanged}s（近似）；原生每轴反馈年龄未知。` +
    '视线为 screen_center +x 代理，非标定光轴。未驱动、未写目标、未拍照。';
}

// Local-only tools (coo_firmware LAN MCP: camera.*, get_pose/solve/move_to, say/screen/laser/... — the full device freedom).
const LOCAL_SPECS = [
  spec('rig_arm_find',
    '找人任务（扫描受限 yaw、疑似正脸即停、不识别身份；M0 用固件反馈序号判稳并把实测 yaw/失败原因如实回报）。op 省略=start：新开一轮并替换旧任务，scope 必填（扭头找我→head 每侧最多20°；转转身子找我→body 每侧最多48°，共用底座 joint1 限幅 ±150°）；side 只指定单侧时填。任务进度/候选轮次只存本 World 实例内存，明确调用才继续/改目标/取消，绝不自动续跑。op=retarget 需 hint：用户说“不是他/看他手上的鸭子”等，旧候选按轮次失效，在最后确认的朝向重拍一张关键帧供 Coo 判断（不移动）。op=continue：放过当前候选从原进度继续原路线，或恢复暂停任务；先校验姿态未被改动。op=cancel：只改任务记录、不再下发任何动作、不自动回位。op=status：只读任务状态。op=continue/retarget 不重排路线、不自动探近。M0 结果含 code/target_yaw_deg/observed_yaw_deg/settled/reached/returned_to_rest/rest_yaw_deg 与 task{id,status,lastYaw,autoReturned,...}；observed yaw 是实际反馈的固件 FK 估计，不是外部真值。内部超时/停稳但未到容差带/扫描预算到且安全条件满足时，运行时自动沿已扫角度范围回起始朝向并置 returned_to_rest=true；旧计划不可 continue/retarget，需重新 start。外部取消/停、失去反馈、示教/标定、目标被别端改不自动回位。扫描期间运行时暂挂呼吸/互动叠加，不要让 Coo 自己关 idle_motion。',
    { type: 'object', properties: {
      op: { type: 'string', enum: ['start', 'continue', 'retarget', 'cancel', 'status'], description: '省略=start（新开一轮）；其余操作当前任务，不需要也不接受任务 id' },
      scope: { type: 'string', enum: ['head', 'body'], description: '仅 op=start 必填：head 每侧最多20°；body 每侧最多48°（小范围扫视，不是整圈），共用同一底座云台 joint1（限幅 ±150°）' },
      side: { type: 'string', enum: ['left', 'right'], description: '仅 start 可填：只看用户指定的单侧；省略则先左后右' },
      hint: { type: 'string', minLength: 1, maxLength: 200, description: '仅 op=retarget 必填：用户改成要找什么（如“他手上的鸭子”），用于重看当前朝向；不代表已确认任何框' },
    }, required: [], additionalProperties: false }, ['act']),
  spec('rig_arm_look',
    '卡卡原地看一眼，本次照片随工具结果返回。不转动；需要转动找人时用 rig_arm_find。',
    { type: 'object', properties: { question: { type: 'string', maxLength: 200, description: '关于照片的问题，留空即可（照片会以附件形式给你看）' } }, additionalProperties: false }, ['read']),
  spec('rig_arm_photo',
    '让卡卡（RIG-Arm）用摄像头拍一张照片，直接显示在它的 240x240 圆屏上（不做 AI 识别、不返回描述）。',
    { type: 'object', properties: {}, additionalProperties: false }, ['act']),
  spec('rig_arm_pose',
    '读取卡卡当前姿态与求解器诊断：5 路舵机实际反馈角（弧度）、当前目标 x/y/z(cm)/roll/pitch/yaw(度)、IK 模式与 ik 诊断（位置/姿态误差、限位饱和、可达性）、标定/微动状态；feedback 含每轴 seq/age_ms/pos 与反馈 FK 的 achieved 估计（seq 只在成功解码新帧时递增，age_ms 为解码后年龄；旧缓存读数不算新样本）。只读。',
    { type: 'object', properties: {}, additionalProperties: false }, ['read']),
  spec('rig_arm_shadow',
    '卡卡的 MJCF 数字影子：由现实反馈 angles 映射 qpos 并 mj_forward 计算虚拟形态，再显示 screen_center 轨迹、site +x 视线代理、固件软夹限余量和主机侧读数未变化时长。' +
    '报告 samples[].qpos_mj 记录每个虚拟形态的 joint1..5 角度。' +
    'source=demo 跑内置离线模拟（不碰设备）；source=live 只读轮询 get_pose 1–10 秒；source=latest 读上次发布的报告。' +
    '不驱动、不写目标、不切模式、不拍照。demo 是模拟不是实机测量；视线不是标定光轴；原生每轴反馈年龄未知，age 只是主机侧近似。' +
    'render=true 时附最终帧 PNG（实体臂 + 青色轨迹 + 橙色代理箭头），不是镜头画面。',
    { type: 'object', properties: {
      source: { type: 'string', enum: ['demo', 'live', 'latest'], description: 'demo=离线模拟；live=只读采样；latest=上次报告' },
      seconds: { type: 'integer', minimum: 1, maximum: 10, description: 'live 采样秒数，默认 3' },
      hz: { type: 'integer', minimum: 1, maximum: 10, description: 'live 采样频率，默认 5 Hz' },
      render: { type: 'boolean', description: 'true 时生成并附最终帧 PNG（demo/live；latest 有图则附）' },
    }, additionalProperties: false }, ['read']),
  spec('rig_arm_solve',
    '用 IK 求解器试算目标位姿（不驱动、不改目标）：x/y/z 单位 cm（范围 x -8..8、y -5..5、z 15..23），yaw/pitch/roll 单位度（yaw -150..150、pitch/roll -60..60；yaw 为底座云台 joint1，限幅 ±150°，不能整圈 360°）。mode 可选 legacy/orientation_first/balanced/position_first；w_pct -1..100（-1=模式预设）覆盖位置权重；cold=true 冷启动。返回 ok、angles(弧度)、pos_err_m、ori_err_rad 等诊断。只读。',
    { type: 'object', properties: {
      x: { type: 'integer', minimum: -8, maximum: 8 }, y: { type: 'integer', minimum: -5, maximum: 5 },
      z: { type: 'integer', minimum: 15, maximum: 23 }, yaw: { type: 'integer', minimum: -150, maximum: 150 },
      pitch: { type: 'integer', minimum: -60, maximum: 60 }, roll: { type: 'integer', minimum: -60, maximum: 60 },
      mode: { type: 'string', enum: ['legacy', 'orientation_first', 'balanced', 'position_first'] },
      w_pct: { type: 'integer', minimum: -1, maximum: 100 },
      cold: { type: 'boolean' },
    }, additionalProperties: false }, ['read']),
  spec('rig_arm_move_to',
    '绝对位姿写入，至少一轴（cm：x ±8、y ±5、z 15..23；度：yaw ±150、pitch/roll ±60）。yaw 是身子/底座云台 joint1：物理与固件限幅 ±150°，可左右各转 150°，仍不能整圈 360°（总 300°）。mode、w_pct 会保持；strict=true 不可达或顶限位则拒绝。detail=true 仍然驱动，只是返回详细预测！只试算用 rig_arm_solve。回执不代表到位。',
    { type: 'object', properties: {
      x: { type: 'integer', minimum: -8, maximum: 8 }, y: { type: 'integer', minimum: -5, maximum: 5 },
      z: { type: 'integer', minimum: 15, maximum: 23 }, yaw: { type: 'integer', minimum: -150, maximum: 150 },
      pitch: { type: 'integer', minimum: -60, maximum: 60 }, roll: { type: 'integer', minimum: -60, maximum: 60 },
      mode: { type: 'string', enum: ['legacy', 'orientation_first', 'balanced', 'position_first'] },
      w_pct: { type: 'integer', minimum: -1, maximum: 100 },
      strict: { type: 'boolean' }, detail: { type: 'boolean' },
    }, additionalProperties: false }, ['act']),
  spec('rig_arm_say',
    '让卡卡的喇叭念一句话（设备 TTS，不经过对话轮次）。text 1..500 字。',
    { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['text'], additionalProperties: false }, ['act']),
  spec('rig_arm_screen',
    '在卡卡 240x240 圆屏上显示一段文字（duration 毫秒 1000..60000，默认 5000）。',
    { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 200 }, duration: { type: 'integer', minimum: 1000, maximum: 60000 } }, required: ['text'], additionalProperties: false }, ['act']),
  spec('rig_arm_laser', '卡卡激光/光剑：mode 0=关、1=开、2=切换。',
    { type: 'object', properties: { mode: { type: 'integer', enum: [0, 1, 2] } }, required: ['mode'], additionalProperties: false }, ['act']),
  spec('rig_arm_calibrate',
    '标定模式：mode=1 进入（舵机卸力并缓动到中位）、mode=0 退出并写入零位。只在用户明确要求标定时调用；进入前确认机械臂周围安全。',
    { type: 'object', properties: { mode: { type: 'integer', enum: [0, 1] } }, required: ['mode'], additionalProperties: false }, ['act']),
  spec('rig_arm_power_mode', '设置卡卡电源模式：performance / balanced / low_power。',
    { type: 'object', properties: { mode: { type: 'string', enum: ['performance', 'balanced', 'low_power'] } }, required: ['mode'], additionalProperties: false }, ['act']),
  spec('rig_arm_ble', '开关蓝牙遥控模式：enable=1 开、0 关。',
    { type: 'object', properties: { enable: { type: 'integer', enum: [0, 1] } }, required: ['enable'], additionalProperties: false }, ['act']),
  spec('rig_arm_timer', '给卡卡设一个提醒：seconds 1..86400 秒后、message 文本。',
    { type: 'object', properties: { seconds: { type: 'integer', minimum: 1, maximum: 86400 }, message: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['seconds', 'message'], additionalProperties: false }, ['act']),
  spec('rig_arm_language', '设置卡卡语言（如 zh-CN / en-US）。',
    { type: 'object', properties: { language: { type: 'string', minLength: 2, maxLength: 16 } }, required: ['language'], additionalProperties: false }, ['act']),
  spec('rig_arm_power_off', '关闭卡卡电源（设备将离线，需手动上电）。只在用户明确要求关机时调用。',
    { type: 'object', properties: {}, additionalProperties: false }, ['act']),
  spec('describe_body',
    '只读身体能力说明（元工具）：返回当前 World 已挂载的真实身体原语索引；可选 name 展开一个原语的参数单位/范围/连续或离散、前置条件、副作用、受理与结果查询、停止/回位规则、证据等级与未验边界。只依据已对账的静态基线与当前 schema；不调用设备、不探测在线、不驱动、不改状态。未入 tools/list 的设计或提案不在说明内；回执不代表任何动作已发生。',
    { type: 'object', properties: { name: { type: 'string', enum: [...BODY_PRIMITIVE_NAMES],
      description: '可选：只展开一个有证据登记的身体原语名；省略返回索引与参数域统计。' } }, additionalProperties: false }, ['read']),
];

function lamp(label, record, busy = false) {
  const stale = record && Date.now() - record.at > 60000;
  const state = busy ? 'loading' : !record || stale ? 'offline' : record.ok ? 'online' : 'error';
  const hint = !record ? '尚无回执' : (stale ? '上次回执已过期 · ' : '') +
    new Date(record.at).toLocaleTimeString() + ' · ' + record.summary;
  return { label, state, hint };
}

export class RigArmWorld {
  id = id;
  busy = false;
  device = null;
  voice = null;

  constructor(ctx, fetchImpl = fetch, detect) {
    this.ctx = ctx;
    this.fetchImpl = fetchImpl;
    this.detect = detect;
    this._track = null; // short-term target memory (vision.js stepTrack): {box,t,yaw,hits} | null
    this._findTask = null; // 2026-12-23 阶段3b：找人任务状态（findtask.js；仅本 World 实例内存）
    this.shadowBusy = false;
  }

  cfg() { return this.ctx?.cfg || {}; }
  local() { return this.cfg().mcpMode === 'rig_local'; }
  readOnly() { return this.cfg().readOnly === true || (this.local() && this.cfg().allowLocalActions !== true); }

  async execute(steps, signal) {
    if (this.busy) return failure('机械臂正忙，本次未发送，也不会排队。');
    const write = steps.some(s => !['self.get_device_status', 'self.arm.teach_status', 'self.camera.take_photo', 'self.camera.preview', 'self.arm.get_pose', 'self.arm.solve'].includes(s.name));
    if (write && this.readOnly()) return failure('当前仅允许读取机械臂状态。');
    this.busy = true;
    const lines = [];
    let sent = 0;
    try {
      const client = makeClient(this.ctx, this.cfg(), this.fetchImpl);
      await client.preflight(steps);
      for (const { name, args } of steps) {
        if (signal?.aborted) return failure([...lines, '请求取消，未发送剩余步骤；已发动作不会撤销。'].join('\n'));
        sent++;
        const r = await client.callTool(name, args);
        if (r.failed) throw new Error(r.text.slice(0, 200));
        lines.push(steps.length === 1 ? r.text : name + ' → ' + r.text);
      }
      this.device = { ok: true, at: Date.now(), summary: write ? '收到设备回执，未确认到位' : '查询成功' };
      return { text: lines.join('\n') + (write ? '\n已收到设备回执，不代表物理动作完成。' : '') };
    } catch (e) {
      const summary = String(e.message || '设备调用失败').slice(0, 200);
      this.device = { ok: false, at: Date.now(), summary };
      lines.push('RIG-Arm 调用失败：' + summary);
      if (write && sent) lines.push('已获回执 ' + (sent - 1) + '/' + steps.length +
        '；当前步骤结果未确认，剩余步骤未发出。请先核实实机，勿重发整组。');
      return failure(lines.join('\n'));
    } finally {
      this.busy = false;
    }
  }

  async reply(args) {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text || text.length > 500 || typeof args.request_id !== 'string' || !new RegExp(REQUEST_ID).test(args.request_id))
      return failure('需要本轮 request_id 和 1–500 字的 text。');
    const url = this.cfg().replyUrl || DEFAULT_REPLY_URL;
    if (!localReply.test(url))
      return failure('回填地址必须是本机的 /internal/reply。');
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: args.request_id, text }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const ack = await res.json();
      if (ack?.ok !== true || ack.request_id !== args.request_id) throw new Error('invalid ack');
      this.voice = { ok: true, at: Date.now(), summary: '文字已回填，未确认播放' };
      return { text: this.voice.summary };
    } catch {
      this.voice = { ok: false, at: Date.now(), summary: '请求已过期或回填未确认' };
      return failure(this.voice.summary + '，请勿补发。');
    }
  }

  async vision({ find, question }, signal) {
    const findOp = find?.op ?? 'start';
    if (!this.local() || (find && this.readOnly() && findOp !== 'status' && findOp !== 'cancel')) return failure('当前不允许转动搜索。');
    if (this.busy) return failure('机械臂正忙，未排队。');
    const url = this.cfg().replyUrl || DEFAULT_REPLY_URL;
    if (!localReply.test(url)) return failure('取景仅允许使用本机网关。');
    this.busy = true;
    this.visionAbort = new AbortController();
    try {
      // 原地取景硬上限仍是 12 s。find 的“扫描预算 / 回位预算”由 vision.js 内部分开计时（M0）：
      // 这里只保留外部停止 + 120 s 兜底；不能再用一个 20 s 超时把回位清理一起中止。
      const signals = [this.visionAbort.signal, AbortSignal.timeout(find ? 120000 : 12000)];
      if (signal) signals.push(signal);
      const stop = AbortSignal.any(signals);
      const client = makeClient(this.ctx, this.cfg(), this.fetchImpl, stop);
      const findPolicy = find ? { ...FIND_POLICY, ...(this.cfg().findPolicy || {}) } : undefined;
      const outcome = await observe({ client, gateway: url.replace(/reply$/, 'camera'), signal: stop, find, question, detect: this.detect,
        track: { get: () => this._track, set: state => { this._track = state; } },
        findTask: { get: () => this._findTask, set: state => { this._findTask = state; } },
        policy: findPolicy });
      // task 的 status/cancel 只回文字与 task，没有 blobs（2026-12-23 阶段3b）。
      this.device = { ok: !outcome.failed, at: Date.now(), summary: outcome.failed ? outcome.text : '本轮取景 ' + (outcome.blobs?.length ?? 0) + ' 张' };
      return outcome;
    } catch (e) {
      return failure('取景未启动：' + e.message);
    } finally {
      this.visionAbort = null;
      this.busy = false;
    }
  }

  async shadow(args = {}, signal) {
    if (this.shadowBusy) return failure('影子正在生成，本次未排队。');
    const source = args.source || 'demo';
    const seconds = args.seconds ?? 3;
    const hz = args.hz ?? 5;
    const render = args.render === true;
    this.shadowBusy = true;
    try {
      const dir = this.cfg().shadowDir || SHADOW_DIR;
      await mkdir(dir, { recursive: true });
      const reportPath = join(dir, 'latest.json');
      const metaPath = join(dir, 'latest.meta.json');
      const pngPath = join(dir, 'latest.png');
      let report;
      let meta;
      let png = null;
      if (source === 'latest') {
        try {
          const bytes = await readFile(reportPath);
          report = validateShadowReport(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
          meta = JSON.parse(await readFile(metaPath, 'utf8'));
          const digest = createHash('sha256').update(bytes).digest('hex');
          if (meta?.schema !== SHADOW_PUBLICATION_SCHEMA || meta.reportSha256 !== digest || !['demo', 'live'].includes(meta.source))
            throw new Error('发布元数据校验失败');
        } catch (e) {
          return failure('尚无可用影子报告，先调用 rig_arm_shadow source=demo 或 live。' + (e?.code === 'ENOENT' ? '' : '（' + String(e.message || e).slice(0, 120) + '）'));
        }
        if (render && meta.snapshotPath === 'latest.png') {
          try { png = await readFile(pngPath); } catch { png = null; }
        }
      } else {
        const py = this.cfg().shadowPython || SHADOW_PYTHON;
        const script = this.cfg().shadowScript || SHADOW_SCRIPT;
        const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const tmpReport = join(dir, `.shadow-${token}.json`);
        const tmpPng = join(dir, `.shadow-${token}.png`);
        const cli = ['-u', script];
        if (source === 'demo') cli.push('--demo');
        else cli.push('--live', '--hz', String(hz), '--seconds', String(seconds), '--url', this.cfg().shadowMcpUrl || SHADOW_MCP_URL);
        cli.push('--out', tmpReport);
        if (render) cli.push('--snapshot', tmpPng);
        try {
          await runShadowProcess(py, cli, {
            cwd: dirname(script),
            timeoutMs: source === 'live' ? Math.max(15000, seconds * 1000 + 15000) : 30000,
            signal,
          });
          const bytes = await readFile(tmpReport);
          report = validateShadowReport(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
          const digest = createHash('sha256').update(bytes).digest('hex');
          await rename(tmpReport, reportPath);
          if (render) await rename(tmpPng, pngPath);
          else await rm(pngPath, { force: true });
          meta = {
            schema: SHADOW_PUBLICATION_SCHEMA,
            publishedAt: new Date().toISOString(),
            source,
            simulated: source === 'demo',
            readOnly: true,
            reportSha256: digest,
            reportPath: 'latest.json',
            snapshotPath: render ? 'latest.png' : null,
            model: 'rig_arm_fixed.xml',
            nativeFeedbackAge: 'unavailable',
            physicalAcceptance: 'not_run',
          };
          const tmpMeta = join(dir, `.shadow-${token}.meta.json`);
          await writeFile(tmpMeta, JSON.stringify(meta, null, 2), 'utf8');
          await rename(tmpMeta, metaPath);
          if (render) png = await readFile(pngPath);
        } finally {
          await rm(tmpReport, { force: true }).catch(() => {});
          await rm(tmpPng, { force: true }).catch(() => {});
        }
      }
      const result = { text: shadowSummaryText(report, meta) };
      if (png) {
        result.blobs = [{
          bytes: png,
          mime: 'image/png',
          name: 'kaka-shadow.png',
          fallbackText: '卡卡 MJCF 影子最终帧：实体臂、青色 screen_center 轨迹、橙色 site +x 代理；不是镜头画面',
        }];
        result.text += ' 附最终帧 PNG（不是镜头画面）。';
      } else if (render) {
        result.text += ' 本次没有可用 PNG。';
      }
      return result;
    } catch (e) {
      return failure('影子生成失败：' + String(e?.message || e).slice(0, 300));
    } finally {
      this.shadowBusy = false;
    }
  }

  describeBody({ name } = {}) {
    // Pure static description: never creates a device client or touches fetchImpl.
    // this.tools() supplies the current World schema; body.js ignores this meta tool (no recursion).
    const manifest = buildBodyManifest(this.tools());
    if (name !== undefined) {
      const one = filterBodyManifest(manifest, name);
      if (!one) return failure('没有这个已登记的身体原语：' + String(name).slice(0, 80));
      return { text: formatBodyDetailText(one), body: one };
    }
    return { text: formatBodyIndexText(manifest), body: manifest };
  }

  tools() {
    const call = (name, args, signal) => this.execute([{ name, args }], signal);
    const handlers = {
      rig_arm_status: (_, signal) => call('self.get_device_status', {}, signal),
      rig_arm_move: (args, signal) => {
        const picked = MOVE_FIELDS.filter(([k]) => Object.hasOwn(args, k));
        if (!picked.length) return failure('至少提供一个移动字段。');
        return this.execute(picked.map(([k]) => ({ name: 'self.arm.' + k, args: { [k]: args[k] } })), signal);
      },
      rig_arm_gesture: ({ action }, signal) => call('self.arm.' + action, {}, signal),
      rig_arm_teach: ({ op }, signal) => call('self.arm.teach_' + op, {}, signal),
      rig_arm_idle_motion: ({ enable }, signal) => call('self.arm.idle_motion', { enable }, signal),
      rig_arm_volume: ({ volume }, signal) => call('self.audio_speaker.set_volume', { volume }, signal),
      kaka_reply: args => this.reply(args),
      rig_arm_look: ({ question }, signal) => this.vision({ question }, signal),
      rig_arm_find: (args, signal) => this.vision({ find: args }, signal),
      rig_arm_photo: (_, signal) => call('self.camera.preview', {}, signal),
      rig_arm_pose: (_, signal) => call('self.arm.get_pose', {}, signal),
      rig_arm_shadow: (args, signal) => this.shadow(args, signal),
      rig_arm_solve: (args, signal) => call('self.arm.solve', args, signal),
      rig_arm_move_to: (args, signal) => MOVE_FIELDS.some(([k]) => Object.hasOwn(args, k))
        ? call('self.arm.move_to', args, signal) : failure('至少提供一轴目标；试算请用 rig_arm_solve。'),
      rig_arm_say: ({ text }, signal) => call('self.audio_speaker.say', { text }, signal),
      rig_arm_screen: (args, signal) => call('self.screen.show_text', args, signal),
      rig_arm_laser: ({ mode }, signal) => call('self.laser.control', { mode }, signal),
      rig_arm_calibrate: ({ mode }, signal) => call('self.dog.calibrate', { mode }, signal),
      rig_arm_power_mode: ({ mode }, signal) => call('self.set_power_mode', { mode }, signal),
      rig_arm_ble: ({ enable }, signal) => call('self.ble.remote_control', { enable }, signal),
      rig_arm_timer: (args, signal) => call('self.timer.set_reminder', args, signal),
      rig_arm_language: ({ language }, signal) => call('self.set_language', { language }, signal),
      rig_arm_power_off: (_, signal) => call('self.power_off', {}, signal),
      describe_body: args => this.describeBody(args),
    };
    const list = this.local() ? [...SPECS, ...LOCAL_SPECS] : SPECS;
    return list.map(tool => {
      const { properties, required = [] } = tool.parameters;
      return { ...tool, barrierAfter: true, endsTurn: tool.name === 'kaka_reply',
        interruptible: tool.name === 'rig_arm_find' || tool.name === 'rig_arm_look',
        handler: async (args = {}, { signal } = {}) => {
        if (signal?.aborted) return failure('请求已取消，未发送。');
        if (tool.name === 'kaka_reply' && !args?.request_id) return failure('缺少 request_id，本轮已结束。不要重试。');
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            required.some(k => !Object.hasOwn(args, k))) return failure('缺少必要参数。');
        for (const [key, value] of Object.entries(args)) {
          if (!Object.hasOwn(properties, key)) return failure('不支持的参数：' + key);
          const p = properties[key];
          if ((p.enum && !p.enum.includes(value)) ||
              (p.type === 'boolean' && typeof value !== 'boolean') ||
              (p.type === 'string' && (typeof value !== 'string' || value.length < p.minLength || value.length > p.maxLength)) ||
              (p.type === 'integer' && (!Number.isInteger(value) || value < p.minimum || value > p.maximum)))
            return failure('参数超出声明范围：' + key);
        }
        if (tool.name === 'rig_arm_find') {
          const op = args.op ?? 'start';
          // op 非 start 时格式已由 enum/类型校验；这里只补条件必填，保持旧 {scope} 调用不变。
          if (op === 'start' && args.scope !== 'head' && args.scope !== 'body')
            return failure('缺少必要参数：scope（op=start 时必填 head 或 body）。');
          if (op === 'retarget' && !(typeof args.hint === 'string' && args.hint.trim().length > 0))
            return failure('op=retarget 需要非空 hint。');
        }
        return handlers[tool.name](args, signal);
      } };
    });
  }

  envPromptVars() { return this.local() ? { control: this.readOnly() ? '只读，禁止转动搜索' : '仅按明确授权动作' } : null; }
  async start() {}
  async stop() { this.visionAbort?.abort(); }

  webUi() {
    return {
      label,
      lamps: [lamp(this.local() ? '本地 MCP' : '云 MCP', this.device, this.busy), lamp('语音回填', this.voice)],
      badges: [{ label: '设备', value: String(this.cfg().deviceId || DEFAULT_DEVICE_ID) },
        { label: '控制', value: this.readOnly() ? '只读' : '按请求执行' }],
      links: [],
      promptDocs: [{
        key: 'worlds.rig-arm.env',
        title: '卡卡（RIG-Arm）环境说明',
        path: ENV_PROMPT,
        role: 'envPrompt',
      }],
    };
  }
}

export default {
  id,
  label,
  defaults: () => ({
    enabled: false,
    mcpMode: 'cloud',
    readOnly: false,
    allowLocalActions: false,
    mcpUrl: DEFAULT_MCP_URL,
    deviceId: DEFAULT_DEVICE_ID,
    tokenSecret: DEFAULT_SECRET,
    requestTimeoutMs: 30000,
    replyUrl: DEFAULT_REPLY_URL,
    shadowDir: SHADOW_DIR,
    shadowPython: SHADOW_PYTHON,
    shadowMcpUrl: SHADOW_MCP_URL,
  }),
  create: (ctx) => new RigArmWorld(ctx),
  describe: {
    tools: SPECS.map((s) => ({ name: s.name, description: s.description, parameters: s.parameters, tags: s.tags })),
    events: [],
  },
};
