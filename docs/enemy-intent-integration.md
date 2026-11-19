# GBCSSFLA 与双敌艇意图识别（2026-11-17）

来源为用户提供的 `GBCSSFLA+意图识别26-11-17.rar`。四个原始文件原样保存在
`algorithm-service/app/vendor/intent_20261117/`，SHA256 见其中的 `manifest.json`；不使用包内的 Python 字节码缓存。

## 算法含义

- GBCSSFLA：GB 粒球划分、CS 布谷鸟搜索与 SFLA 洗牌蛙跳优化组成的护航围捕控制器。固定 3 UAV + 3 USV，每个敌方目标至少需要 3 个成员进入三维捕获半径；保留原包的飞行准备、追击、守卫、围捕与撤退指令。
- 双敌艇意图模型：带粒球残差分支的时序 Transformer。输入包含 29 个编队特征和每艘敌艇 8 个个体特征，共 45 维；每次使用 32 帧窗口。时序编码维度 32、4 个注意力头、1 层，输出集结、规避、打击、监视、跟踪五类概率。
- 意图指敌艇运动行为，与语音 ASR、语音指令意图解析独立。本次不接实机遥测，不重新训练模型。

## 网页使用

进入“算法仿真”，选择“智能粒球仿真护航”。在左侧“敌艇意图识别”中：

1. 勾选“启用 GBCSSFLA + 意图识别”，选择手动或自动处置及演示轨迹。启用后固定两艘敌艇。
2. 展开“场景配置”，点击“生成场景”。修改识别设置也需要重新生成场景。
3. 点击“编队护航（H）”。先完成我方编队，再播放观测窗口。32 帧累计完成前不显示预测。
4. 观察左侧的进度、识别类别与五类概率。手动模式使用现有按钮/语音控制；自动模式依照原包映射：打击→围捕，跟踪/规避→守卫，集结/监视→护航监视。

自动围捕仍需两个目标都被感知，自动守卫需至少一个目标被感知。显式人工指令优先；观测期间仅接受撤退/编队启动，撤退会取消尚未完成的观测。暂停由现有运行器统一冻结。识别仅控制本地仿真。

## 数据与结果的边界

原 CSV 包含 45 个会话，原划分为 35 训练、5 验证、5 测试。本次只从原始 5 个测试会话选择演示轨迹；类别选择仅筛选样本，不作为模型输出。推理前移除标签，只把已观测的前 32 帧送入模型，后续轨迹不参与推理。

原脚本的评估 CLI 会对完整会话的多个窗口取平均；网页沿用原集成界面的首窗口识别，二者概率不能直接互换。实际测试中，“打击”样本的首窗口最高概率约 49%，与“监视”约 47% 接近，网页如实展示。五个演示样本不能证明实际环境的泛化识别率。

回放使用原包的固定空间变换、外围观测段及后续接近段，时间随项目的物理速度比例伸长；场景输出继续经过速度和船体避碰约束。模型读取原始 CSV 运动特征，不读取为展示而变换的坐标。轨迹结束后敌艇保持末位置；规避类别可按原包逻辑在观察到守卫运动后继续规避。界面明确标记“数据集回放”。

## 依赖与启动

普通护航模式不导入 PyTorch；意图识别模式需要当前算法 Python 解释器安装额外依赖：

```powershell
# 按本机 Python 路径创建独立环境；已有科学计算环境可使用 --system-site-packages
python -m venv algorithm-service/.venv
algorithm-service/.venv/Scripts/python.exe -m pip install -r algorithm-service/requirements-intent.txt
# CPU 版 PyTorch 也可使用官方索引 https://download.pytorch.org/whl/cpu
```

统一演示启动器读取 `config/aliyun-demo.local.psd1` 的 `PythonPath`，将其设置为本机
`algorithm-service/.venv/Scripts/python.exe` 的绝对路径。`npm run dev` 会优先发现此虚拟环境。
原来的数据库、语音服务与控制通道配置保持各自含义。

本机验证环境：Windows x64、Python 3.13.15、PyTorch 2.15.0+cpu、pandas 3.1.1。

## 接口与测试

沿用 `/api/algorithm-runs/{runId}/prepare`：算法代码仍为 `ESCORT_GUARD`，指令配置仍为
`escort-20261027`，额外传入：

```json
{"enemyIntent":{"enabled":true,"mode":"automatic","scenario":"strike"},"threatCount":2}
```

`scenario` 支持 `random` 和五个英文类别名。模型/数据路径固定在服务端，网页不能指定文件路径。
运行帧 `metrics.enemyIntent` 返回来源、会话 ID、观测状态、进度、类别、概率、处置方式与是否人工接管；通过现有 Java→网页轮询链路传递，无需新增数据库表或修改 Unity 构建。

验证包括：与原包首窗口分类逐样本对照、未来帧/标签隔离、同步轨迹校验、启动前静止、观测前无预测、手动/自动处置、感知门槛、人工指令优先、取消观测及原护航/指令协议回归。

```powershell
cd algorithm-service
.venv/Scripts/python.exe -m pytest tests/test_enemy_intent.py tests/test_flight_preparation.py tests/test_command_escort.py tests/test_runner_protocol.py -q
```
