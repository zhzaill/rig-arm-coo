// Pure, read-only capability description for the RIG-Arm body as exposed by the local World.
// It never calls the device. Parameters are derived from the World's live tool schemas; only
// semantics below are curated. Design proposals (not in tools/list) must never be added here.

export const BODY_DESCRIPTION_SCHEMA = 'rig_arm_body_description/v1';
export const BODY_BASELINE_DATE = '2026-12-24';

export const EVIDENCE_LEVELS = Object.freeze({
  E1: '真机实测（只覆盖所列受测切片）',
  E2: '仅仿真/离线测试，不是真机能力',
  E0: '仅在真机 tools/list 中暴露；本次未找到能力验收证据，未定级',
});

export const NON_BODY_WORLD_TOOLS = Object.freeze({
  kaka_reply: '语音请求的文字回填通道，不是机械臂身体动作；回填成功不代表扬声器已播放。',
  rig_arm_shadow: 'MJCF 派生/只读参照，不是身体真相或控制入口；demo 是模拟，live 只读采样。',
});

const LOCAL_WRITE = '仅在 rig_local 本地模式；allowLocalActions=true 且 readOnly 不为真；World 不忙；用户明确授权并确认周围空间安全。';
const ACCEPTED_QUERY = '设备回执只代表受理或已下发，不代表完成、到位或停稳。动作后读 rig_arm_pose / rig_arm_status 的相关反馈；需要视觉证据用新的 rig_arm_look，旧图不算。无自动重试。';
const NO_EMERGENCY = '无专用急停/自动回位；已发动作不能撤回；阻塞或中止只影响后续下发，不是硬件安全停。';

const DEFS = {
  rig_arm_status: {
    summary: '读取设备状态（电量、网络、固件、声音、屏幕等）。',
    readOnly: true,
    deviceTools: ['self.get_device_status'],
    preconditions: ['本地 World 可用；设备可达。只读，不受 allowLocalActions 限制。'],
    sideEffects: ['不驱动、不切模式；仅更新 World 的结果指示灯（主机侧）。'],
    result: { mode: 'synchronous_read', acceptance: '查询型工具，无异步受理编号。', query: '直接读本次返回文本中的设备状态；不同字段有各自含义，不是动作完成证明。' },
    stop: { isEmergencyStop: false, rules: ['只读，无停止动作。'] },
    evidence: { level: 'E1', basis: ['2026-12-23 21:54 真机只读探测：tools=42、firmware 3.8.2-coo、电量 83% 等（Logs/2026-12-23-kaka-closeout/device-status-after-restart.txt）。'], limits: ['只证明该次只读状态路径'] },
  },
  rig_arm_move: {
    summary: '相对移动：按 x,y,z,yaw,pitch,roll 顺序逐轴下发增量，至少给一个字段。',
    readOnly: false,
    deviceTools: ['self.arm.x', 'self.arm.y', 'self.arm.z', 'self.arm.yaw', 'self.arm.pitch', 'self.arm.roll'],
    constraints: ['至少提供一个移动字段（schema 本身无必填字段，由 World handler 拒绝空参）。', '给出多个字段时按 x→y→z→yaw→pitch→roll 分多次设备调用；部分成功后失败不会回滚。', '所有数值参数是整数档位；当前没有连续浮点参数或插补。'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['会实际驱动舵机；逐轴回执只证明该步已受理，可能部分完成。', '不切 IK 模式、不自动回位。'],
    result: { mode: 'accepted_only_sequential', acceptance: '每轴返回设备文字回执；最后文本提醒“不代表物理动作完成”。', query: ACCEPTED_QUERY, notCompletion: ['整体动作到位', '未列出的目标轴保持不变'] },
    stop: { isEmergencyStop: false, rules: [NO_EMERGENCY, 'AbortSignal 只阻止尚未发送的后续轴；当前已发轴不撤销。', '失败或取消不自动重放。'] },
    evidence: { level: 'E2', basis: ['world.test.mjs 覆盖范围校验、顺序调用、部分回执与取消后不发剩余轴。'], limits: ['仅离线映射/顺序验证；未找到按此 World 组合入口完成的专项真机签收。'] },
  },
  rig_arm_gesture: {
    summary: '执行一个预置手势（离散动作名）。',
    readOnly: false,
    deviceTools: ['self.arm.stretch', 'self.arm.apology', 'self.arm.shy', 'self.arm.coquetry', 'self.arm.bow', 'self.arm.feign_death', 'self.arm.wag_tail', 'self.arm.node', 'self.arm.shake'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['会实际执行大幅或小幅动作；长度、姿态与结束位置由固件预置轨迹决定。'],
    result: { mode: 'accepted_only', acceptance: '设备文字回执；不是到位或观感确认。', query: '可用 rig_arm_pose 的反馈角估计实际姿态；观感仍需人眼确认；失败不自动重试。' },
    stop: { isEmergencyStop: false, rules: [NO_EMERGENCY, '无 gesture 专用取消参数。'] },
    evidence: { level: 'E2', basis: ['world.test.mjs 覆盖云/本地工具映射与参数枚举。'], limits: ['仅离线；不证明具体手势真机到位、观感或可靠性。'] },
  },
  rig_arm_teach: {
    summary: '示教：status 只读；start 进入并放松舵机；stop 结束保存；cancel 取消丢弃；play 回放已录轨迹。',
    readOnly: false,
    deviceTools: ['self.arm.teach_status', 'self.arm.teach_start', 'self.arm.teach_stop', 'self.arm.teach_cancel', 'self.arm.teach_play'],
    constraints: ['op=status 是只读分支；其余 op 会改变示教/运动状态。', '按真机 tools/list：start 先回站立再放松舵机，100 ms 录制、最长 15 s，超时自动结束且不回放；stop 结束并保存但也不自动回放；play 才回放；cancel 丢弃轨迹。'],
    preconditions: [LOCAL_WRITE, 'start 会放松舵机；须托住/防护，确认周围安全。'],
    sideEffects: ['可能回站立、放松舵机、保存或丢弃轨迹、回放轨迹等物理动作。'],
    result: { mode: 'mixed_by_op', acceptance: 'status 同步返回文本；其余操作回执仅代表受理/已下发。', query: '用 op=status 查示教状态和是否有可回放轨迹；用 rig_arm_pose 查姿态；没有通用完成回执。' },
    stop: { isEmergencyStop: false, rules: [NO_EMERGENCY, 'cancel 只取消示教并丢弃录制，不是急停；超时或取消后的实际状态需用 status/pose 复核。'] },
    evidence: { level: 'E2', basis: ['world.test.mjs 只覆盖映射；权威语义来自本次真机 tools/list 快照的 teach_* 描述。'], limits: ['示教动作本身无本次真机验收；现有 World 描述与真机工具描述不一致，见 D-04。'], knownConflicts: ['D-04：World 的 rig_arm_teach 描述把 stop 写成“结束并回放”，真机 self.arm.teach_stop 明确“保存但不自动回放”，回放需 play；本说明以真机 tools/list 为准，旧描述未改。'] },
  },
  rig_arm_idle_motion: {
    summary: '开关空闲微动（1 开 / 0 关）；不是急停。',
    readOnly: false,
    deviceTools: ['self.arm.idle_motion'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['切换待机时的呼吸/小幅自主动作；不改变 targets。'],
    result: { mode: 'accepted_only', acceptance: '设备回执仅代表已受理开关命令。', query: '以 rig_arm_pose 或 rig_arm_status 的当前状态为准；关闭命令不是立即静止保证。' },
    stop: { isEmergencyStop: false, rules: ['enable=0 只关闭空闲微动，不是急停，也不撤销已发动作。'] },
    evidence: { level: 'E2', basis: ['world.test.mjs 覆盖 0/1 参数与设备映射。'], limits: ['仅离线；M0 hold 的真机结果不等同于本开关的整体验收。'] },
  },
  rig_arm_volume: {
    summary: '设置音量百分比 0–100。',
    readOnly: false,
    deviceTools: ['self.audio_speaker.set_volume'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['修改设备音量；不发声。'],
    result: { mode: 'accepted_only', acceptance: '设备回执；不改行确认实际音量。', query: '读 rig_arm_status 的音量字段。' },
    stop: { isEmergencyStop: false, rules: ['只读效果，无停止语义。'] },
    evidence: { level: 'E2', basis: ['world.test.mjs 覆盖范围拒绝与设备映射。'], limits: ['仅离线；无本次真机音量验收。'] },
  },
  rig_arm_find: {
    summary: '原地找人任务：head 每侧最多 20°；body 经 24° 步进到每侧最多 48°；共用底座 yaw，疑似正脸即停，不识别身份。',
    readOnly: false,
    deviceTools: ['self.arm.get_pose', 'self.arm.teach_status', 'self.arm.solve', 'self.arm.move_to', 'self.arm.motion_hold', 'self.camera.take_photo', 'self.camera.capture_status'],
    constraints: ['op 省略=start。start 需要 scope=head|body；retarget 需要非空 hint；scope/side 只对 start 有意义。', 'start 新开一轮并替换旧任务；continue/retarget/cancel/status 操作该 World 实例内的现有任务，不接受任务 id。', '任务记录只在当前 World 进程内存，重启即丢。', '只写 yaw 与 strict；不切模式，不改其它目标，不自动探近。', '数值角度均为整数档位；当前没有连续角度/步长参数。'],
    preconditions: [LOCAL_WRITE, 'start/continue/retarget 需要可写；status/cancel 在只读下也允许且不发设备调用。', '示教空闲、五轴反馈有效且新鲜、IK 严格试算通过、无饱和；取景网关仅允许本机 /camera；有任何其它 World 请求在途则忙拒。'],
    sideEffects: ['只驱动底座 yaw（joint1）分段转动并拍照；扫描时用 motion_hold 暂挂呼吸/互动叠加；疑似候选保留在当前任务历史。', '无跨控制端独占锁、无碰撞检测；其它控制端可改目标。'],
    result: { mode: 'blocking_world_task', acceptance: 'World handler 会等待整轮 vision(...) 结束再返回结构化对象，没有另发的 accepted/command_id。Cortico 宿主把哪些结构化字段最终呈现给模型，尚无真机验证（D-01）。', query: '结果从本次调用的返回对象读：text、frames、blobs、task；失败/取消尽量带 code/causeCode 与最后确认 yaw。op=status 只查/更新任务记录，不是异步命令回执查询。', fields: ['code', 'causeCode', 'targetYawDeg/observedYawDeg/yawErrorDeg', 'settled', 'reached', 'returnedToRest/restYawDeg', 'frames[].measured_yaw_deg', 'task{id,status,scope,side,startYaw,lastYaw,cursor,generation,autoReturned,...}'], notCompletion: ['returnedToRest 只表示运行时回位；settled 只表示停稳；reached 还要 IK 无饱和且实测在容差内。', 'measured yaw 是固件反馈 FK 估计，不是外部光学真值。'] },
    stop: { isEmergencyStop: false, rules: [
      '正常完成、内部 motion_timeout / settled_short / budget_timeout 且安全门满足：运行时沿已扫范围按 ≤24° 步长回本次起点，成功后 returnedToRest=true、autoReturned=true，旧计划不可 continue/retarget，需重新 start。',
      'settled_short=已新鲜停稳但超容差；不拍照、不算到达；回位是安全清理，不是把偏差“修成”到达。',
      '外部取消/用户说停、宿主打断、失去反馈、示教/标定、目标被别端改、IK/安全门不满足：不再下发，不自动回位；最后由 return_incomplete 等原因报告。',
      'op=cancel 只改已有任务记录为终态、不调用设备、不自动回位；不能并发打断正在运行的调用，也不是急停。',
      'motion_hold 是带 TTL 的叠加暂挂（生产 15 s 续租），不是所有权/急停；外部中断后 hold 等 TTL 到期，不撤销已发目标。',
    ] },
    evidence: { level: 'E1', basis: ['真机直接实例化 RigArmWorld：head 完整成功 24.2 s、3 图、实测 yaw [−2.98, 20.21, −19.34]°、终点 −0.38°、returnedToRest=true。', '真机 body 测试切片：注入 yawReachTolDeg=1.0（非生产默认 3.0），目标 48° 实测 46.29°、差 −1.71°，判 settled_short，回位 yaw 0 成功、returnedToRest=true。', '真机只读核对 get_pose.feedback.seq/age 与 motion_hold；25 点静差谱误差 maxabs 2.275°。'], limits: ['head 完整成功只在该构建和受测起始位姿；不是任意朝向/任意负载。', 'body 只有到正向 48° 的受测切片；生产默认 yawReachTolDeg=3.0 下完整 body、左右 ±48° 完整路径、真实 Coo 语音触发均未验。', 'external stop/target_changed/stale/ik_refused/hold_refused/return_incomplete 等多为离线测试；口头“停”的端到端时延仍开放（U-04）。', '1.0° 是测试注入，不得写成生产 1.0° 容差已验证。'] },
  },
  rig_arm_look: {
    summary: '原地取景看一眼；不转动；照片随结果返回。',
    readOnly: true,
    deviceTools: ['self.camera.take_photo', 'self.camera.capture_status'],
    constraints: ['只读，不驱动机械臂，不是人脸识别；question 只是文字提示/回传标签。', 'World 内部先把设备 take_photo 的 accepted+view 当异步受理，再 poll capture_status 到终态并从本机网关取图；失败不给旧图。'],
    preconditions: ['仅 rig_local 本地模式；取景网关仅本机；World 不忙；示教/标定等设备拒绝照常透传为失败。'],
    sideEffects: ['触发相机拍照/上传；机械臂不移动。会更新 World 的最近结果灯。'],
    result: { mode: 'blocking_world_call_with_internal_async_capture', acceptance: '给调用方的是等取景完成后的结果对象；设备内部 take_photo 的 accepted 不是最终结果。', query: '本次返回的 blobs（image/jpeg）就是这一轮照片；没有独立的公开异步结果查询 id；12 s 超时或中断失败后不要拿旧图。', fields: ['text', 'blobs[{bytes,mime:"image/jpeg",name,fallbackText}]'] },
    stop: { isEmergencyStop: false, rules: ['只读取景，不涉及运动停止。', '工具标 interruptible：宿主打断可中止等待/上传流程，但无 motion 急停或设备 capture_cancel 的公开调用参数。'] },
    evidence: { level: 'E1', basis: ['2026-12-22 真机回环：2044 ms、1 blob、JPEG 9053 B（world/AGENTS.md）。'], limits: ['历史构建证据；M0 最终重载后的运行实例未重做真机 look；不外推到任意相机/网关状态。'] },
  },
  rig_arm_photo: {
    summary: '拍照显示到 240×240 圆屏（preview）；不做 AI 识别、不返回画面附件。',
    readOnly: false,
    deviceTools: ['self.camera.preview'],
    preconditions: [LOCAL_WRITE, '相机已初始化；否则设备前置检查失败。'],
    sideEffects: ['拍照并显示在设备屏幕；不改机械臂目标。'],
    result: { mode: 'accepted_only', acceptance: '设备回执；不等同照片已显示成功。', query: '本工具不返回图像/识别结果；要带图证据用 rig_arm_look。' },
    stop: { isEmergencyStop: false, rules: ['非运动动作；无停止/回位语义。'] },
    evidence: { level: 'E2', basis: ['world.test.mjs 的局部回环验证 self.camera.preview 映射。'], limits: ['仅离线/回环；无本次真机 preview 验收。'] },
  },
  rig_arm_pose: {
    summary: '只读当前姿态：实际反馈角、当前 targets、IK 诊断、标定/反馈新鲜度。',
    readOnly: true,
    deviceTools: ['self.arm.get_pose'],
    preconditions: ['本地 World 可用；设备可达；只读，不受 allowLocalActions 限制。'],
    sideEffects: ['不驱动、不改目标/模式；仅更新 World 的结果指示灯。'],
    result: { mode: 'synchronous_read', acceptance: '查询型工具，无异步受理。', query: '直接读本次文本/设备 JSON：angles、targets、ik、fb_valid、feedback{seq[],age_ms[],pos[],achieved{...}} 等。', notCompletion: ['angles 是实际反馈换算；feedback.seq 只在成功解码新帧时递增，重复旧 seq 不是新测量。', 'feedback.achieved 是固件 FK 对反馈的估计，不是外部真值；当前每轴约 1.3 s 才更新，不能当 50 Hz。', 'ik_ok/targets 达标不是物理到位。'] },
    stop: { isEmergencyStop: false, rules: ['只读，无停止动作。'] },
    evidence: { level: 'E1', basis: ['2026-12-23 真机只读核对 get_pose.feedback seq/age、motion_hold held/yield/释放后恢复；25 点静差谱。'], limits: ['只读反馈路径已验；新鲜度约 1.3 s/轴，不满足 50 Hz 内环观测；非最终重载后重新验收所有字段。'] },
  },
  rig_arm_solve: {
    summary: '只用 IK 试算目标位姿；不驱动、不改当前目标/控制状态。',
    readOnly: true,
    deviceTools: ['self.arm.solve'],
    constraints: ['六个位姿量全部可选；省略的字段通常沿用当前目标（由固件定义），本说明不把试算结果当物理状态。'],
    preconditions: ['本地 World 可用；只读；不受 allowLocalActions 限制。'],
    sideEffects: ['只做逆运动学计算，不改 targets/不驱动舵机；仅更新 World 的结果指示灯。'],
    result: { mode: 'synchronous_read', acceptance: '同步返回求解诊断文本（ok、误差、饱和等），无异步受理。', query: '直接读本次 solver 结果；ok 不是实机可达/到位，要发目标另用 rig_arm_move_to。' },
    stop: { isEmergencyStop: false, rules: ['只读计算，无停止动作。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 含 self.arm.solve；world.test.mjs 仅有封装/参数层离线测试。'], limits: ['P0/P1 未找到按此 World 只读入口逐项签收；试算输出不是实机到位证据。'] },
  },
  rig_arm_move_to: {
    summary: '绝对笛卡尔目标写入（x/y/z/cm、yaw/pitch/roll/度）；至少给一个目标轴。',
    readOnly: false,
    deviceTools: ['self.arm.move_to'],
    constraints: ['当前目标轴参数均为整数档位；至少提供一个目标字段（x/y/z/yaw/pitch/roll），mode/w_pct/strict/detail 单独不算目标。', '省略的目标轴/模式保持当前值；detail=true 仍然会驱动，不是试算。', 'strict=true 时求解不可达或顶限位则拒绝；strict=false 的行为由既有 IK/限位决定。'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['写入 targets 并由既有 2 ms IK/舵机链路实际驱动；可能因 IK 不可达、关节饱和、负载等与目标有偏差。'],
    result: { mode: 'accepted_only', acceptance: '设备回执 true/文本仅表示目标已下发/已设；不是到位或停稳。', query: '用 rig_arm_pose 的 targets、ik 与新鲜 feedback.achieved 判断；旧 seq 不算新样本；未到位不自动重试。', notCompletion: ['回执 true', 'IK 求解 ok', 'targets 等于期望'] },
    stop: { isEmergencyStop: false, rules: [NO_EMERGENCY, '无 move_to 专用取消/回位；后续 rig_arm_move/gesture/find 等会争用同一目标层，外部控制端可能覆盖。'] },
    evidence: { level: 'E1', basis: ['M0 真机静差谱用 yaw 绝对目标 move_to 采 25 点：误差 mean −0.280°、sd 0.871°、maxabs 2.275°；find 真机也驱动 yaw 小角度。'], limits: ['仅验证 yaw 小角度、空载、受测起始位姿、健康反馈与既有模式；不证明所有笛卡尔轴/大范围/负载都到位。'] },
  },
  rig_arm_say: {
    summary: '让设备喇叭朗读一段文字（设备 TTS，不经过对话轮次）。',
    readOnly: false,
    deviceTools: ['self.audio_speaker.say'],
    constraints: ['World schema 接受 1..500 字符；真机 tools/list 的 self.audio_speaker.say 声明“最长 300 字节 UTF-8”。有效上限取更小者，中文多字节时不得按 500 字发长句。', '异步执行；true 只表示任务已受理，不代表已经出声或播完。'],
    preconditions: [LOCAL_WRITE, 'TTS 网关/网络可达；网关不可达时设备仍可能先回受理，不能把受理当有声音。'],
    sideEffects: ['可能发声；不改机械臂目标。'],
    result: { mode: 'accepted_only', acceptance: '设备 true=任务受理；无本工具的播放完成回执。', query: '没有可靠的独立结果查询；只能结合外部观测/日志，必要用 rig_arm_look 拍照但也不能证明听感；不要因丢回执自动重发造成重复朗读。' },
    stop: { isEmergencyStop: false, rules: ['无公开的停止/取消朗读参数；设备受理后由固件/TTS 链决定，不能把停发当中断。'] },
    evidence: { level: 'E0', basis: ['接口见真机 tools/list 与 World 映射；世界层测试未覆盖此入口。'], limits: ['无本次真机朗读验收；发声/内容/时延取决于网关，true 不是播放成功。'] },
  },
  rig_arm_screen: {
    summary: '在 240×240 圆屏显示通知文字，duration 毫秒后自动消失。',
    readOnly: false,
    deviceTools: ['self.screen.show_text'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['改屏幕显示；不改机械臂目标。'],
    result: { mode: 'accepted_only', acceptance: '设备回执仅代表已受理显示命令。', query: '无可靠结果查询；可用 rig_arm_look 看屏幕但不是显示成功证明。' },
    stop: { isEmergencyStop: false, rules: ['到期自动消失由固件决定；无公开的立即清除参数，不是运动停止。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.screen.show_text；World 映射存在。'], limits: ['本次未找到该 World 入口的真机/离线专项验收。'] },
  },
  rig_arm_laser: {
    summary: '激光/光剑：mode 0 关闭、1 开启、2 切换。',
    readOnly: false,
    deviceTools: ['self.laser.control'],
    preconditions: [LOCAL_WRITE, '遵守激光安全，不照射人眼。'],
    sideEffects: ['切换激光输出；不驱动机械臂。'],
    result: { mode: 'accepted_only', acceptance: '设备回执；true 不是当前激光状态证明。', query: '读设备状态（如可用）；无专门结果查询。' },
    stop: { isEmergencyStop: false, rules: ['mode=0 是关闭激光，不是机械急停；不能用 mode=2 假定一定关闭。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.laser.control；World 映射存在。'], limits: ['本次未找到真机/离线专项验收；不得把回执当视觉确认。'] },
  },
  rig_arm_calibrate: {
    summary: '标定模式：1 进入（舵机卸力并缓动到中位），0 退出并写入零位。',
    readOnly: false,
    deviceTools: ['self.dog.calibrate'],
    preconditions: [LOCAL_WRITE, '仅用户明确要求标定；进入前确认周围安全并支撑/防护，因为舵机卸力。'],
    sideEffects: ['舵机卸力、缓动到中位或写入零位；会改变标定/控制状态，可能掉臂。'],
    result: { mode: 'accepted_only', acceptance: '设备回执不等于标定成功/零位正确。', query: '用 rig_arm_pose.fb_valid/angles 与需要的标定流程另验；本工具不返回标定质量。' },
    stop: { isEmergencyStop: false, rules: ['mode=0 是退出/完成标定并写零位，不是急停；不自动回位。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.dog.calibrate；World 映射存在。'], limits: ['未做真机标定验收；不得把 mode 回执当安全或精度证明。'] },
  },
  rig_arm_power_mode: {
    summary: '设置电源模式：performance / balanced / low_power。',
    readOnly: false,
    deviceTools: ['self.set_power_mode'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['改变电源/休眠策略；不直接驱动机械臂。'],
    result: { mode: 'accepted_only', acceptance: '设备回执，未确认模式已生效。', query: '读 rig_arm_status 或设备状态；无自动重试。' },
    stop: { isEmergencyStop: false, rules: ['非停止工具；不改运动目标。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.set_power_mode；World 映射存在。'], limits: ['本次未找到专项验收；回执不证明电源模式效果。'] },
  },
  rig_arm_ble: {
    summary: '开关蓝牙遥控模式（enable 1 开 / 0 关）。',
    readOnly: false,
    deviceTools: ['self.ble.remote_control'],
    preconditions: [LOCAL_WRITE, '开启后其它蓝牙控制端也可能发令；确认没有非预期控制者。'],
    sideEffects: ['改变控制入口；不直接驱动；开启期间外部输入可能改变运动。'],
    result: { mode: 'accepted_only', acceptance: '设备回执，不确认已配对/可控。', query: '读 rig_arm_status；不能把回执当独占控制权。' },
    stop: { isEmergencyStop: false, rules: ['enable=0 仅关闭该遥控入口，不是急停。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.ble.remote_control；World 映射存在。'], limits: ['本次未找到专项验收；有外部控制权风险，不当作安全隔离。'] },
  },
  rig_arm_timer: {
    summary: '设置设备提醒（seconds 秒后，message 文本）。',
    readOnly: false,
    deviceTools: ['self.timer.set_reminder'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['登记提醒；到点由设备触发事件，不直接驱动机械臂。'],
    result: { mode: 'accepted_only', acceptance: '回执只证明提醒已登记，不代表会准时触发或在响。', query: '无本工具结果查询；设备事件/日志另行核对。' },
    stop: { isEmergencyStop: false, rules: ['无公开取消提醒参数；不涉及运动停止。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.timer.set_reminder；World 映射存在。'], limits: ['本次未找到专项验收；时区/计时/送达未验。'] },
  },
  rig_arm_language: {
    summary: '设置显示/语音语言（如 zh-CN、en-US）。',
    readOnly: false,
    deviceTools: ['self.set_language'],
    preconditions: [LOCAL_WRITE],
    sideEffects: ['改变界面/语音语言；不驱动机械臂。'],
    result: { mode: 'accepted_only', acceptance: '设备回执；未确认显示/语音已切换。', query: '读 rig_arm_status 中相关字段（若有）；无自动重试。' },
    stop: { isEmergencyStop: false, rules: ['非停止工具。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.set_language；World 映射存在。'], limits: ['本次未找到专项验收。'] },
  },
  rig_arm_power_off: {
    summary: '关闭设备电源并进入深度睡眠；设备离线，需手动上电。',
    readOnly: false,
    deviceTools: ['self.power_off'],
    preconditions: [LOCAL_WRITE, '只在用户明确要求关机时；之后设备将离线并需手动上电。'],
    sideEffects: ['关机/深度睡眠，设备离线；未完成的动作/任务可能中断且无法保证安全姿态。'],
    result: { mode: 'accepted_only', acceptance: '关机回执可能送达也可能随断电丢失；不代表已安全停止。', query: '之后设备将不可达；不能靠结果查询确认。' },
    stop: { isEmergencyStop: false, rules: ['power_off 不是急停或安全掉电保护；不会回正，断电后机械可能倒下。'] },
    evidence: { level: 'E0', basis: ['真机 tools/list 暴露 self.power_off；World 映射存在。'], limits: ['本次未执行也未验收；不得当安全停。'] },
  },
};

export const BODY_PRIMITIVE_NAMES = Object.freeze(Object.keys(DEFS));

function parameterDomain(p) {
  if (p.type === 'number') return 'continuous';
  if (p.type === 'integer' || p.type === 'boolean' || (p.type === 'string' && Array.isArray(p.enum))) return 'discrete';
  if (p.type === 'string') return 'text';
  return p.type || 'unknown';
}

function describeParameter(name, p, semantics = {}) {
  const out = { name, type: p.type, domain: parameterDomain(p), required: semantics.required ?? false };
  if (semantics.unit) out.unit = semantics.unit;
  if (p.type === 'number' || p.type === 'integer') {
    out.minimum = p.minimum;
    out.maximum = p.maximum;
    if (p.type === 'integer') out.step = 1;
    else if (Number.isFinite(p.multipleOf)) out.step = p.multipleOf;
  }
  if (Array.isArray(p.enum)) out.values = p.enum.slice();
  if (typeof p.minLength === 'number' || typeof p.maxLength === 'number') {
    out.minLength = p.minLength;
    out.maxLength = p.maxLength;
  }
  if (p.description) out.description = p.description;
  if (semantics.note) out.note = semantics.note;
  return out;
}

const PARAM_SEMANTICS = {
  rig_arm_move: { x: { unit: 'cm' }, y: { unit: 'cm' }, z: { unit: 'cm' }, yaw: { unit: 'deg' }, pitch: { unit: 'deg' }, roll: { unit: 'deg' } },
  rig_arm_volume: { volume: { unit: '%' } },
  rig_arm_find: {
    op: { note: '省略=start；离散操作名。' }, scope: { note: '仅 op=start 必填；离散范围名，角度是任务档位不是参数。' },
    side: { note: '仅 op=start 可填；离散方向。' }, hint: { note: '仅 op=retarget 必填，1..200 字文本；不是运动量。' },
  },
  rig_arm_look: { question: { note: '可选文本提示/标签；不参与运动。' } },
  rig_arm_solve: { x: { unit: 'cm' }, y: { unit: 'cm' }, z: { unit: 'cm' }, yaw: { unit: 'deg' }, pitch: { unit: 'deg' }, roll: { unit: 'deg' }, w_pct: { unit: '%', note: '-1 表示使用模式预设权重。' }, cold: { note: 'true=冷启动求解。' } },
  rig_arm_move_to: { x: { unit: 'cm' }, y: { unit: 'cm' }, z: { unit: 'cm' }, yaw: { unit: 'deg' }, pitch: { unit: 'deg' }, roll: { unit: 'deg' }, w_pct: { unit: '%', note: '-1 表示使用模式预设权重。' }, detail: { note: 'true 仍会驱动，不是只算。' } },
  rig_arm_screen: { duration: { unit: 'ms' } },
  rig_arm_timer: { seconds: { unit: 's' } },
  rig_arm_idle_motion: { enable: { note: '1=开，0=关；不是急停开关。' } },
  rig_arm_laser: { mode: { note: '0=关，1=开，2=切换。' } },
  rig_arm_calibrate: { mode: { note: '1=进入标定并卸力，0=退出并写零位。' } },
  rig_arm_ble: { enable: { note: '1=开蓝牙遥控，0=关。' } },
};

export function buildBodyManifest(worldTools) {
  const byName = new Map((worldTools || []).map(t => [t.name, t]));
  const primitives = BODY_PRIMITIVE_NAMES.map(name => {
    const d = DEFS[name];
    const wt = byName.get(name);
    if (!wt) throw new Error('World 工具表缺少身体原语：' + name);
    const schema = wt.parameters || {};
    const props = schema.properties || {};
    const req = new Set(schema.required || []);
    const sem = PARAM_SEMANTICS[name] || {};
    const parameters = Object.entries(props).map(([key, p]) => describeParameter(key, p, { ...(sem[key] || {}), required: req.has(key) }));
    const rec = {
      name, summary: d.summary, readOnly: d.readOnly, parameters,
      constraints: (d.constraints || []).slice(),
      preconditions: d.preconditions.slice(), sideEffects: d.sideEffects.slice(),
      result: { ...d.result, fields: d.result.fields ? d.result.fields.slice() : undefined },
      stop: { isEmergencyStop: d.stop.isEmergencyStop, rules: d.stop.rules.slice() },
      deviceTools: d.deviceTools.slice(),
      evidence: {
        level: d.evidence.level, label: EVIDENCE_LEVELS[d.evidence.level],
        basis: d.evidence.basis.slice(), limits: d.evidence.limits.slice(),
        ...(d.evidence.knownConflicts ? { knownConflicts: d.evidence.knownConflicts.slice() } : {}),
      },
    };
    if (rec.result.fields === undefined) delete rec.result.fields;
    return rec;
  });
  const worldNames = [...byName.keys()];
  const bodySet = new Set(BODY_PRIMITIVE_NAMES);
  const nonBody = worldNames.filter(n => n !== 'describe_body' && !bodySet.has(n));
  const continuousCount = primitives.reduce((n, p) => n + p.parameters.filter(x => x.domain === 'continuous').length, 0);
  const discreteCount = primitives.reduce((n, p) => n + p.parameters.filter(x => x.domain === 'discrete').length, 0);
  const textCount = primitives.reduce((n, p) => n + p.parameters.filter(x => x.domain === 'text').length, 0);
  return {
    schema: BODY_DESCRIPTION_SCHEMA, baselineDate: BODY_BASELINE_DATE,
    static: true, deviceCalls: 0, readOnly: true,
    evidenceLevels: { ...EVIDENCE_LEVELS },
    scopeNote: '只描述当前真实 World/固件工具表中已有的身体原语；未入 tools/list 的设计/提案不收录、不可调用。',
    counts: { worldBodyPrimitives: primitives.length, continuousParameters: continuousCount, discreteParameters: discreteCount, textParameters: textCount },
    nonBodyWorldTools: nonBody.map(name => ({ name, reason: NON_BODY_WORLD_TOOLS[name] || '非身体原语，未纳入本说明。' })),
    primitives,
  };
}

export function filterBodyManifest(manifest, name) {
  const one = manifest.primitives.find(p => p.name === name);
  if (!one) return null;
  return { ...manifest, counts: { ...manifest.counts, selectedPrimitives: 1 }, primitives: [one] };
}

function rangeText(p) {
  if (Array.isArray(p.values)) return '值=' + p.values.join(' | ');
  if (Number.isFinite(p.minimum) && Number.isFinite(p.maximum)) return '范围=' + p.minimum + '..' + p.maximum + (p.step === 1 ? '（整数步长 1）' : (p.step ? '（步长 ' + p.step + '）' : ''));
  if (Number.isFinite(p.minLength) || Number.isFinite(p.maxLength)) return '长度=' + (p.minLength ?? '?') + '..' + (p.maxLength ?? '?');
  return '无固定数值范围';
}

export function formatBodyIndexText(manifest) {
  const lines = [];
  lines.push('卡卡身体能力说明 v0（只读静态基线 ' + manifest.baselineDate + '；不探测在线、不调用设备、不驱动）。');
  lines.push('只列当前已在 tools/list 出现的身体原语；未入表的设计/提案不在这里，也不能调用。');
  lines.push('证据等级：E1=' + EVIDENCE_LEVELS.E1 + '；E2=' + EVIDENCE_LEVELS.E2 + '；E0=' + EVIDENCE_LEVELS.E0 + '。');
  lines.push('参数域：当前 ' + manifest.counts.worldBodyPrimitives + ' 项身体原语共 ' + manifest.counts.discreteParameters + ' 个离散/整数/枚举参数、' + manifest.counts.continuousParameters + ' 个连续数值参数、' + manifest.counts.textParameters + ' 个文本参数。');
  lines.push('原语索引：');
  for (const p of manifest.primitives) lines.push('- ' + p.name + ' [' + p.evidence.level + (p.readOnly ? '·只读' : '') + '] ' + p.summary);
  if (manifest.nonBodyWorldTools.length) lines.push('非身体工具（不在本说明能力表）：' + manifest.nonBodyWorldTools.map(n => n.name).join('、') + '。');
  lines.push('查单个原语全文：describe_body({name:"<原语名>"})；返回参数单位/范围、前置条件、副作用、受理与结果查询、停止规则、证据与限制。');
  return lines.join('\n');
}

export function formatBodyDetailText(manifest) {
  const p = manifest.primitives[0];
  const lines = [];
  lines.push(p.name + ' · ' + p.summary);
  lines.push('证据等级：' + p.evidence.level + ' — ' + p.evidence.label + (p.readOnly ? '；只读' : '；可能有物理副作用'));
  lines.push('参数：' + (p.parameters.length ? '' : '无。'));
  for (const x of p.parameters) {
    lines.push('- ' + x.name + ': ' + x.type + ' / ' + (x.domain === 'continuous' ? '连续数值' : x.domain === 'discrete' ? '离散' : x.domain === 'text' ? '文本' : x.domain) + '；' + rangeText(x) + (x.unit ? '；单位=' + x.unit : '') + '；' + (x.required ? '必填' : '可选') + (x.note ? '；' + x.note : '') + (x.description ? '；说明=' + x.description : ''));
  }
  for (const c of p.constraints) lines.push('约束：' + c);
  for (const c of p.preconditions) lines.push('前置：' + c);
  for (const c of p.sideEffects) lines.push('副作用：' + c);
  lines.push('受理/结果模式：' + p.result.mode + ' — ' + p.result.acceptance);
  lines.push('结果查询：' + p.result.query);
  for (const f of (p.result.fields || [])) lines.push('回执字段：' + f);
  for (const c of (p.result.notCompletion || [])) lines.push('不算完成：' + c);
  lines.push('停止/回位：急停=' + (p.stop.isEmergencyStop ? '是' : '否'));
  for (const c of p.stop.rules) lines.push('- ' + c);
  lines.push('对应真机工具：' + p.deviceTools.join('、'));
  for (const c of p.evidence.basis) lines.push('证据：' + c);
  for (const c of p.evidence.limits) lines.push('边界/未验：' + c);
  for (const c of (p.evidence.knownConflicts || [])) lines.push('已知冲突：' + c);
  return lines.join('\n');
}

export function validateBodyAgainstTools(worldTools, snapshot) {
  const errors = [];
  const warnings = [];
  const names = (worldTools || []).map(t => t.name);
  const bodyNames = BODY_PRIMITIVE_NAMES;
  const worldSet = new Set(names);
  for (const n of bodyNames) if (!worldSet.has(n)) errors.push('World 缺少身体原语：' + n);
  const nonBody = names.filter(n => n !== 'describe_body' && !bodyNames.includes(n));
  for (const n of nonBody) if (!NON_BODY_WORLD_TOOLS[n]) errors.push('未登记的非身体 World 工具：' + n);
  for (const n of Object.keys(NON_BODY_WORLD_TOOLS)) if (!worldSet.has(n)) errors.push('World 工具表缺少已登记非身体工具：' + n);
  if (!worldSet.has('describe_body')) errors.push('World 工具表缺少 describe_body 只读元工具');
  // Parameters and enum values must not drift from the World's real schema.
  const byName = new Map(worldTools.map(t => [t.name, t]));
  for (const name of bodyNames) {
    const wt = byName.get(name);
    if (!wt) continue;
    const d = DEFS[name];
    const props = wt.parameters?.properties || {};
    for (const dev of d.deviceTools) if (!snapshot.tools.some(t => t.name === dev)) errors.push(name + ' 映射的设备工具不在 tools/list：' + dev);
    if (!Object.keys(props).length && Object.keys(PARAM_SEMANTICS[name] || {}).length) errors.push(name + ' 参数语义多出 schema 未声明的字段');
    for (const k of Object.keys(PARAM_SEMANTICS[name] || {})) if (!Object.hasOwn(props, k)) errors.push(name + ' 参数语义含不存在的参数：' + k);
  }
  const referenced = new Set(bodyNames.flatMap(n => DEFS[n].deviceTools));
  const deviceNames = snapshot.tools.map(t => t.name);
  const unreferenced = deviceNames.filter(n => !referenced.has(n));
  const snapshotSet = new Set(deviceNames);
  if (snapshotSet.size !== deviceNames.length) errors.push('设备 tools/list 有重复工具名');
  if (deviceNames.includes('describe_body')) errors.push('describe_body 不应对设备固件 tools/list 声称存在');
  if (deviceNames.some(n => /perform_recipe|describe_body/.test(n))) errors.push('设计提案名出现在设备 tools/list');
  return {
    ok: errors.length === 0, errors, warnings,
    counts: { worldTools: names.length, worldBodyPrimitives: bodyNames.length, worldNonBodyTools: nonBody.length, deviceTools: deviceNames.length, referencedDeviceTools: deviceNames.length - unreferenced.length, unreferencedDeviceTools: unreferenced.length },
    unreferencedDeviceTools: unreferenced,
  };
}
