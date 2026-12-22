# 主仿真面板的 11 分类轨迹识别与三阶段队形演示

## Windows 一键启动

在已配置 MySQL、SAN60 和项目依赖的原项目目录执行 `npm run dev:san60`。启动器会等待后端健康检查通过，再打开 [系统总览](http://127.0.0.1:5177/)。可以直接打开 [轨迹演示](http://127.0.0.1:5177/trajectory)，登录后会回到仿真页。未启动任务时该入口只准备预览。

同一个入口可以进入 [地面站](http://127.0.0.1:5177/ground-station)、[光电视觉](http://127.0.0.1:5177/vision) 和 [态势感知](http://127.0.0.1:5177/situational-awareness)。在态势感知页选择“回放与外部输入”使用本机 SAN60 回放，选择“卫星信号热力图”查看热力图。可选的识别模型和插值库配置见[三模块迁移说明](地面站-光电视觉-SAN60-迁移对比.md)。

前端默认端口为 5177，后端为 8081，SAN60 为 8775，轨迹服务为 8096。安装轨迹依赖和准备本机标签的步骤见下文。使用模板配置且没有模型和样本时，一键启动会明确使用合成数据及测试权重。该结果仅供演示。配置了自己的路径但数据不完整时，启动器会报告缺少的文件。设置 `TRAJECTORY_SERVICE_URL` 可使用单独管理的服务。

在原终端按 Ctrl+C 停止。也可在项目目录另开 PowerShell 执行以下命令，关闭本次启动器管理的进程。MySQL 和外部服务会保留。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\demo.ps1 -Action Stop
```

## 使用仿真面板

登录后打开 [算法仿真](http://127.0.0.1:5177/?workspace=simulation&trajectory=1)，或从“系统总览 → 算法仿真 → 智能粒球仿真护航”开启“敌艇意图识别 · 11 类仿真”。旧地址 `/trajectory` 会跳转到这个面板。快捷链接在没有正在运行或暂停的场景时默认选中轨迹 01 和自动处置，只准备预览。使用原有主场景的 3 架无人机、3 艘无人艇、1 艘护航目标和 2 个运动目标，全程只发送仿真位姿。

1. 选择“识别后手动处置”或“识别后自动处置”。预设模式可从 11 项中选择或随机轮换。感知模式实时读取场景中的两个虚拟目标，未接入实机。
2. 更换轨迹、来源或处置方式后点击“生成场景”。待 Unity 加载完成后，点击“编队护航（H）”或按 H。建议先用 8 倍速查看。
3. 编队准备完成后，从 0/32 开始观测。收齐 32 对坐标后调用一次 `predict_behavior`。识别结果与置信度来自模型。判别失败会保留错误状态并停止推进。
4. 手动模式等待“确认执行”，自动模式直接播放。主面板和 Unity 依次显示三个阶段。点击“停止”后可更换轨迹并再次生成场景。

| 模型输出 | 主要展示动作 | 合成测试示例 |
|---|---|---|
| `CLASS_02`、`CLASS_06`、`CLASS_10` | 伴随护航队形 | 轨迹 02 |
| `CLASS_01`、`CLASS_03`、`CLASS_04`、`CLASS_05`、`CLASS_07`、`CLASS_11` | 弧形守卫队形 | 轨迹 01 |
| `CLASS_08`、`CLASS_09` | 协同收敛队形 | 轨迹 08 |

## 手动分开启动合成演示（可选）

已通过 `npm run dev:san60` 启动的用户可以跳过本节。请勿重复启动同一端口的服务。

在项目根目录打开两个 PowerShell 窗口。以下命令使用已有的 Python 虚拟环境和平台依赖。新环境先用 Python 3.10 或更高版本创建 `algorithm-service/.venv`，并按项目说明准备 Java、数据库和前端依赖。

**窗口一** 启动本机推理服务。

```powershell
Set-Location algorithm-service
if (!(Test-Path -LiteralPath .\config\local_labels.json)) {
    Copy-Item -LiteralPath .\config\local_labels.example.json -Destination .\config\local_labels.json
}
.\.venv\Scripts\python.exe -m pip install -r requirements-trajectory.txt
.\.venv\Scripts\python.exe -m tools.trajectory_server --synthetic
```

**窗口二** 用现有开发脚本启动平台。

```powershell
npm run dev
```

使用终端打印的前端地址加上 `/?workspace=simulation&trajectory=1`。如果本地运行的是旧版 Spring，需要重新加载新控制器和仿真运行器。用 Ctrl+C 停止本次启动的服务。

脱敏附件含两份 Python 源码和说明，未提供权重、样本或中文名称。`--synthetic` 首次运行在 `algorithm-service/trajectory-local/synthetic/` 生成 11 组 CSV 轨迹、测试模型和配置。测试模型用附件定义的网络在合成曲线上短时训练，播放用轨迹另行生成。此模式在进程内忽略真实文件的路径覆盖。预设编号只用于选取坐标，模型从坐标计算输出，测试置信度不能代表真实数据的分类效果。正常模式缺少权重或数据时会报告错误，不会自动切换测试模型。

## 挂载自己的数据

将 `algorithm-service/config/trajectory.json` 和 `algorithm-service/config/local_labels.example.json` 复制到本机私有目录，将模板副本命名为 `local_labels.json`。如果已有本地标签文件，请保留原文件。路径相对于配置文件所在目录解析，也支持绝对路径。JSON 中 Windows 路径可直接使用正斜杠。

```json
{
  "checkpoint": "model.pt",
  "samples_csv": "samples.csv",
  "local_labels": "local_labels.json",
  "csv_encoding": "utf-8-sig",
  "preset_column": "preset_id",
  "preset_groups": ["S01","S02","S03","S04","S05","S06","S07","S08","S09","S10","S11"]
}
```

在 `algorithm-service` 目录启动真实配置。

```powershell
.\.venv\Scripts\python.exe -m tools.trajectory_server --config D:/trajectory/trajectory.json
```

| 环境变量 | 用途 |
|---|---|
| `TRAJECTORY_CONFIG` | 服务配置 JSON，默认 `algorithm-service/config/trajectory.json`。命令行 `--config` 优先 |
| `TRAJECTORY_CHECKPOINT` | 覆盖 `checkpoint` |
| `TRAJECTORY_SAMPLES_CSV` | 覆盖 `samples_csv` |
| `TRAJECTORY_LOCAL_LABELS` | 覆盖 `local_labels` |
| `TRAJECTORY_SERVICE_URL` | 在 Spring 进程中设置上游地址，默认 `http://127.0.0.1:8096`。与 Python 的 `--port` 保持一致 |

正常模式每次请求读取配置和标签，CSV 和权重按路径、修改时间缓存。文件更新后刷新页面并重新生成场景，使浏览器和运行器加载同一份配置。修改进程环境变量时需重启对应进程。请使用可信的本地模型，客户端不能传入文件路径。

### 列名与中文标签

在复制的 `local_labels.json` 中按需填写以下字段。保留模板中已有的 `ui_zh`、`preset_display_zh`、完整的 `class_display_zh` 和 `stage_display_zh`。以下片段只展示部分键。

```json
{
  "csv_column_rename": {
    "session": "preset_id",
    "frame": "frame_index",
    "t": "timestamp",
    "track": "agent_id",
    "x": "pos_x",
    "y": "pos_y",
    "rx": "ref_pos_x",
    "ry": "ref_pos_y",
    "valid": "has_ref_node"
  },
  "raw_to_class_id": {},
  "class_display_zh": { "CLASS_01": "类别 01" },
  "stage_display_zh": { "MODE_CRUISE": "巡航" },
  "preset_display_zh": { "PRESET_01": "轨迹 01" }
}
```

- `csv_column_rename` 按“CSV 原列名 → 标准列名”生效，先重命名，再按 `preset_column` 分组。已符合要求的列可省略，避免将多个字段映射成同一列名。
- CSV 分组使用 `PRESET_01` 到 `PRESET_11`、`CLASS_01` 到 `CLASS_11` 或 1 到 11 时按编号排序。原始类别分组通过 `raw_to_class_id` 排序。自定义会话 ID 请用 `preset_groups` 指定 11 个互不重复的值，未指定则按 11 组首次出现顺序读取。每组按帧号寻找最早的连续 32 组完整双目标记录，同一帧时间戳与参考信息一致，相邻观测时间严格递增。找不到完整窗口时报错。
- `raw_to_class_id` 的键为权重 `class_names` 中的原始名称，值为 `CLASS_01` 至 `CLASS_11`，需提供完整双射。只在未定义此键时兼容旧键 `class_alias_map`。空映射下标准编号按名称识别，其他名称沿用附件的模型索引顺序。未挂载标签文件时回退显示枚举。私有列名和原始类别名不会随标签接口下发。
- `expected_class_id` 是预设对应的期望编号，`matchesPreset` 标记该次推理是否一致。队形仅取决于模型真实输出 `class_id`。如果不一致，检查样本分组顺序、原始类别映射及模型本身的预测。运行中的 `--synthetic` 只读取测试配置，切换正式模型时应使用上面的 `--config` 方式启动。
- `class_display_zh`、`stage_display_zh` 和 `preset_display_zh` 的空值或缺失项回退到枚举。模板使用中性类别名，没有根据轨迹猜测业务名称。

### 模型与窗口

服务在 CPU 上使用 `torch.load(..., weights_only=True)`。权重需包含附件兼容的 `config`、`scaler`、`state_dict` 和 11 项 `class_names`。窗口长度为 32，特征按附件的 45 维顺序排列，归一化参数需与该顺序一致。附件的唯一源码适配是将同目录的 `stage_mapping` 改为 Python 包内相对导入。

每行包含 `frame_index, timestamp, agent_id, pos_x, pos_y, ref_pos_x, ref_pos_y, has_ref_node`。每帧两个不同的固定智能体各一行，ID 统一为整数或非空字符串。帧号为整数，时间戳为严格递增的数值，同帧时间戳和参考信息需一致。坐标和时间戳必须有限。无参考节点时传 `has_ref_node=0` 和有限的占位参考坐标。时间单位、空间单位及 ID 的排序应与训练时一致。

## 接口

| 方法与地址 | 请求和结果 |
|---|---|
| `GET /api/trajectory/labels` | 返回四个公开展示字典 |
| `GET /api/trajectory/presets` | 返回 `data_source` 和 11 项 `presets`，每项含 `preset_id` 和排序后的 64 行 `rows` |
| `POST /api/trajectory/classify` | 二选一提交 `{"preset_id":"PRESET_01"}` 或 `{"rows":[...64 行...]}`。直接提交坐标时无需读取 CSV |
| `POST /api/algorithm-runs/{runId}/intent-response` | 由主面板为当前运行中的手动待确认场景发送确认。无需请求体，不能传入类别、对象或动作 |

在 `algorithm-service` 中运行以下命令可直接验证本机 Python 接口的两种输入。

```powershell
$api = 'http://127.0.0.1:8096/api/trajectory'
$window = (Invoke-RestMethod "$api/presets").presets[0]
$body = @{ rows = $window.rows } | ConvertTo-Json -Depth 5 -Compress
Invoke-RestMethod "$api/classify" -Method Post -ContentType 'application/json' -Body $body
Invoke-RestMethod "$api/classify" -Method Post -ContentType 'application/json' -Body '{"preset_id":"PRESET_01"}'
```

Python 直接返回 `class_id`、0 到 1 的 `confidence` 和由 `stage_mapping.py` 产生的三项 `stages`。Spring 将其放入统一的 `data` 字段，需登录并通过 `GET /api/auth/csrf` 获取令牌，POST 请求体上限 64 KiB。前端 `src/api/trajectory.ts` 已处理会话、CSRF 和响应解包。无效输入返回 422，模型、配置或 CSV 不可用时返回 503。错误响应只携带错误枚举。

## 主仿真如何同步

- `VirtualFleetConfigView.vue` 在准备场景时传入 `enemyIntent.model=double_99`、来源、模式和预设 ID。`runner.py` 在独立虚拟仿真中选择 `TrajectoryEscortAdapter`。Python 运行器从服务端获取配置标签及轨迹，浏览器不能提前指定分类结果。
- 挂载的样本 CSV 使用上述长表和列名转换。主界面的“外部轨迹导入”保留既有 CSV/JSON 宽表格式 `timestamp,boat_1_x,boat_1_y,boat_2_x,boat_2_y,reference_x,reference_y`，使用前 32 帧。预设与手动导入保留模型输入的原始坐标和时间戳，画面将两条曲线一起旋转、缩放、平移，并按船体间距和限速插值。仿真感知模式每隔 4 个仿真步从安全修正后的场景位姿采一对点。
- 运行器在 32 帧后提交实际的 64 行观测，校验返回的三项阶段与 `stage_mapping.py` 一致。第一阶段进入巡航或弧形编队，第二阶段按预测类别展示对应队形，第三阶段按枚举保持或恢复护航。每一阶段至少 48 个仿真步，等待成员到位且满足间距后推进。暂停时不推进。
- `display_formations.py` 复用已有巡航环、守卫弧和协同环的几何位置，按虚拟成员速度逐步移动。收敛只展示外围队形。此模式不调用捕获、撞击或毁伤流程，拒绝场中改放目标或启动捕获。撤回后停止队形展示。
- 仿真帧的 `metrics.enemyIntent` 包含 `class_id`、`confidence`、`stages`、`stageIndex`、`responseAction` 和 `responseComplete`。Vue 通过 `virtualAlgorithmFrameAdapter.ts` 将显示信息与位姿一同发给现有 Unity WebGL。主场景 `frontend/public/unity-virtual-fleet/index.html` 在收到对应运行编号和帧序号的 `poseFrameApplied` 后同步更新中文状态层与参考圈高亮。

## 海面参考圈

启用 11 类识别并生成场景后，点击相机工具栏的虚线圆按钮可同时显示或隐藏双圈。画面下方的青蓝和橙红图例可分别开关外圈与内圈。编辑米数后按 Enter 或移开焦点生效。半径采用整数米，需满足 1 ≤ 内圈 < 外圈 ≤ 1000。初始外圈 168 米、内圈 32 米，刷新页面恢复默认值。调整仅影响画面。

两个圈都以 `PROTECTED-001` 的实时水平位置为圆心，位于海面浪峰上方。收到 Unity 当前场景的位姿回执后，`MODE_ARC_FORMATION` 与 `MODE_PERIMETER_OBS` 高亮外圈，`MODE_COOP_CONVERGE` 与 `MODE_SHOW_RESULT` 高亮内圈。其他阶段两圈均为低亮度。暂停时保留当前高亮，停止或更换场景时清除。

在 `local_labels.json` 已有的 `ui_zh` 对象中添加或更新下列三个键。若缺少配置，使用示例中的默认文案。

```json
{
  "ui_zh": {
    "range_rings_toggle": "范围参考圈",
    "outer_ring_label": "外层范围",
    "inner_ring_label": "内层范围"
  }
}
```

WebGL 桥通过 `referenceRings` 接收本场景的显示参数，并在高亮或设置变化时调用 `PlatformBridge.SetReferenceRings`。重建时将项目内 `unity-tools/virtual-fleet/Assets` 的相应源文件合并到完整 Unity 工程，构建后只部署 `Build` 目录，保留本项目的 `index.html`。

## 回归测试

```powershell
# 项目根目录
.\backend\mvnw.cmd -f backend/pom.xml "-Dtest=TrajectoryHttpTests,IntentResponseTests,IntentResponseHttpTests" test
npm --prefix frontend run test -- EnemyIntentPanel EnemyIntentTelemetry VirtualFleetMinimalInterface VirtualFleetReturnInfrastructure unityReturnInfrastructureBridge virtualAlgorithmFrameAdapter SimulationUnityWebglPanel
Set-Location algorithm-service
.\.venv\Scripts\python.exe -m pip install pytest
.\.venv\Scripts\python.exe -m pytest -q tests/test_trajectory_api.py tests/test_trajectory_escort.py tests/test_display_formations.py
```
