# P1-ASR D1 — nly 本地识别服务

依据：规划 v1.3 最终稿、分工 v1.1 最终稿（2026-09-23）。nly负责前端/Python/Unity兼容；mxy负责Java、部署与测试。此目录不引用或修改算法Runner，不访问业务数据库，不生成任务命令。

## 部署约束

### 前后端与硬件组统一部署（2026-11-09）

“本地模型”默认指运行前后端的当前电脑上的 Whisper Small，不与一号无人机或机载电脑绑定。
前后端开发电脑同时保留本地 Whisper Small 和阿里云；硬件组电脑可只部署 Whisper Small，使用同一套前后端。
识别服务的部署位置与指令最终控制的设备相互独立。

首次在新电脑配置时，将 `config/aliyun-demo.example.psd1` 复制为 `config/aliyun-demo.local.psd1`，填写本机数据库配置、`LocalAsrPythonPath` 和 `LocalAsrModelPath`。
路径留空时默认使用本仓库 `asr-service/.venv/Scripts/python.exe` 和 `asr-service/models/whisper-small`。
`LocalAsrEnabled = $true` 时，统一启动入口会校验模型文件 SHA256、启动并预热 Whisper Small，再启动 Java 与网页；停止入口会关闭本次启动的服务，保留数据库。
硬件组无需填写 `AliyunAppKey`、`AliyunAccessKeyId`、`AliyunAccessKeySecret`，全部留空即可。开发电脑填写这三项后，两种识别方式同时可用。

```powershell
# 项目根目录：MySQL 已启动、本机模型与依赖已部署
& .\scripts\demo.ps1 -Action Check
& .\scripts\demo.ps1 -Action Start
# 另一终端关闭本次启动的前后端与本地 ASR
& .\scripts\demo.ps1 -Action Stop
```

### 网页选择本地 / 阿里云

前端真实识别入口默认选择本地模型，也可以手动选择阿里云；录音、上传与原请求恢复期间锁定来源。
请求用 `X-ASR-Provider: local` 或 `aliyun` 指定来源，音频 multipart 格式保持不变。
未提供此请求头的旧客户端继续使用后端 `app.voiceintelligence.provider` 配置。
同一请求编号不能更换来源；后端缓存指纹包含实际选择的来源，切换需要结束旧请求并开始新录音。
本地失败不会自动调用阿里云。页面只展示“待识别验证”或最近一次结果，不把模型选中状态当成在线证明。

默认 Java 和 ASR 同机，通过 `127.0.0.1:18082` 通信。如果以后确实需要跨电脑部署，可选用以下配置；统一启动入口按同机部署处理：

```text
# 机载电脑：监听本机实际局域网 IPv4 地址，默认仍为 127.0.0.1
ASR_BIND_HOST=<机载电脑局域网IPv4>
ASR_PORT=18082
# 模型路径、ASR_SERVICE_TOKEN、CPU线程数仍按下文配置

# 地面电脑 Java：只由管理员配置目标地址，不接受网页传入地址
APP_VOICEINTELLIGENCE_BASE_URL=http://<机载电脑局域网IPv4>:18082
APP_VOICEINTELLIGENCE_ALLOW_REMOTE_LOCAL_ASR=true
# APP_VOICEINTELLIGENCE_TOKEN 与 ASR_SERVICE_TOKEN 使用相同安全凭据
```

Java 需要加载本仓库 `application-local.example.yml` 对应配置。机载端端口仅向地面后端开放；跨不可信网络时使用可信 TLS 反向代理，后端支持显式端口的 HTTPS 地址。
网页只访问 Java，云端凭据和机载服务凭据不会下发到浏览器。局域网通信不依赖公网；模型仍运行在机载电脑上。
现有依赖锁针对 Windows x64，机载端的操作系统、CPU 架构与模型推理速度需在实际硬件上另行验证。
切换识别来源不会改变指令解析、提案确认与设备控制通道，也不会把“起飞”新增为实机能力。

- 首轮目标：mxy i5-10500 / 约16GB，Java、Python、浏览器同机。
- Python：Windows x64 / 3.13.15，独立venv。small / CPU INT8 / 默认6线程 / beam size 2；`requirements-lock-win-py313.txt` 为nly已验证环境，mxy需重新安装核验。
- 服务的模型指纹计算使用分块SHA256，可在mxy现有Python 3.9诊断环境运行；这不表示3.9依赖已锁定。正式部署仍以本目录Python 3.13锁文件为准。
- 模型：`Systran/faster-whisper-small` revision `536b0662742c02347bc0e980a01041f333bce120`。4个文件SHA256写在 `asr_server.py` 的 `MODEL_FILES`，启动逐一检查；没有模型时不下载，ready保持503。
- 解码配置版本包含模型 revision 和 beam size；改变 beam size 会改变服务 revision，Java 必须同步预期版本。支持 1、2、3、5 四档，默认为2。对比档位时应使用相同录音，并同时比较识别文本。
- 可选 `command-fastpath` 在 Whisper 前尝试 Sherpa-ONNX Zipformer 14M INT8；只有输出与整队任务的一个明确短口令完全匹配时才直接返回，其余文本转交 Whisper beam 2。源码默认仍为 `whisper-small`，本机是否启用由启动环境配置决定。不能把单独 Zipformer 的任意转写用于自动控制：本地 `newrecording.wav` 基准中它漏掉/错认了口令，混合配置因此触发了 Whisper 回退。
- Zipformer 权重目录按 [model-manifest-zipformer.json](model-manifest-zipformer.json) 固定到上游 commit 和 SHA256；模型目录仍由 `.gitignore` 排除，不应提交权重。
- 启用 `command-fastpath` 后，后端预期模型 revision 也要同步为服务启动日志中的实际 revision；默认 `whisper-small` 的 beam 2 revision 已在后端示例配置中设置。
- 只监听127.0.0.1；不提供CORS、查询、取消、意图或控制接口。浏览器只访问Java。
- 模型缓存允许落盘；在线音频只使用内存。无multipart临时文件，日志仅ID/状态/阶段耗时、音频时长与字节数/PID/是否提交worker，不记录音频或文字。
- ASR超时不会强行取消计算；单槽直到实际worker结束才释放。D1卡死可由mxy人工停止本服务进程；不要终止Runner。

## 安装（mxy按自己的仓库路径进入目录）

```powershell
Set-Location '<仓库绝对路径>\asr-service'
py -3.13 -m venv .venv
& .\.venv\Scripts\python.exe -m pip install -r requirements-lock-win-py313.txt
& .\.venv\Scripts\python.exe -m pip check
& .\.venv\Scripts\python.exe -m unittest -v test_asr_server
```

模型部署时单独下载（首次需要网络，运行服务不需要；不要提交模型到Git）：

```powershell
& .\.venv\Scripts\python.exe -c "from huggingface_hub import snapshot_download; print(snapshot_download('Systran/faster-whisper-small', revision='536b0662742c02347bc0e980a01041f333bce120', allow_patterns=['config.json','model.bin','tokenizer.json','vocabulary.txt'], local_dir='models/whisper-small'))"
```

要试用快速口令路径，先安装锁定的 `sherpa-onnx` 依赖，然后把清单列出的 INT8 模型文件下载到独立目录：

```powershell
& .\.venv\Scripts\python.exe -c "from huggingface_hub import snapshot_download; print(snapshot_download('csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23', revision='204ad334e2e683fd295359930cc16fc0432a23ac', allow_patterns=['tokens.txt','encoder-epoch-99-avg-1.int8.onnx','decoder-epoch-99-avg-1.int8.onnx','joiner-epoch-99-avg-1.int8.onnx'], local_dir='models/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23'))"
$env:ASR_ENGINE = 'command-fastpath'
$env:ASR_MODEL_PATH = (Resolve-Path '.\models\whisper-small').Path
$env:ASR_ZIPFORMER_MODEL_PATH = (Resolve-Path '.\models\sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23').Path
```

此档位的 `ASR_READY.modelRevision` 会包含 Zipformer commit、Sherpa 版本、精确口令策略和 Whisper beam 配置；Java 的预期 `model-revision` 必须使用该完整值。测试结果：`start.wav` 通过 Zipformer 快速路径，HTTP 请求约 0.57 秒；`newrecording.wav` 因转写不满足精确口令而回退 Whisper，约 16.9 秒并得到完整四条任务口令。样本很少，尚不足以证明全部说话人、噪声和设备下的识别率；保持默认 Whisper 档位，完成更多真实口令验收后再切换。

支持将已核对的4个模型文件复制到目标目录，服务启动仍会校验SHA256。离线依赖安装需提前准备相同Windows/Python版本的wheel包，不等同于仅缓存模型。

## 启动

先检查 `Get-NetTCPConnection -LocalPort 18082 -State Listen -ErrorAction SilentlyContinue`，有占用时核对所有者，不盲目结束进程。

```powershell
$env:ASR_MODEL_PATH = (Resolve-Path '.\models\whisper-small').Path
$env:ASR_CPU_THREADS = '6'
$env:ASR_BEAM_SIZE = '2'
$env:ASR_PORT = '18082'
# 从双方约定的私密配置取得同一随机凭据。请勿把值写入仓库、聊天或命令行参数。
$privateToken = Read-Host '输入Java和ASR共用的内部随机凭据（至少32个ASCII字符）' -AsSecureString
$env:ASR_SERVICE_TOKEN = [System.Net.NetworkCredential]::new('', $privateToken).Password
$env:PYTHONIOENCODING = 'utf-8'
& .\.venv\Scripts\python.exe .\asr_server.py
```

前台日志先显示 `ASR_STARTING` 与自己的PID，预热后 `ASR_READY`。配置/模型不正确时 `ASR_NOT_READY`，不输出秘密或内部异常路径。另一终端 `Invoke-RestMethod http://127.0.0.1:18082/health/ready`；就绪 `{"ready":true}`。Java环境变量名称由mxy实现决定，本目录不虚构后端配置键。

## 停止与人工恢复

1. mxy通知所有页面暂停提交。
2. 首选ASR前台终端Ctrl+C；等待该PID退出（仍在推理时不会假装已经停止）。
3. 若卡住，按启动日志PID核实：

```powershell
$asrProcessId = [int](Read-Host 'ASR_STARTING日志中的PID')
$candidate = Get-CimInstance Win32_Process -Filter "ProcessId = $asrProcessId"
$candidate | Select-Object ProcessId,ExecutablePath,CommandLine
# 人工确认：命令行必须指向本目录asr_server.py，不能是algorithm-service/runner.py。
```

确认后仅终止该PID：`Stop-Process -Id $asrProcessId`；再用 `Get-Process -Id $asrProcessId -ErrorAction SilentlyContinue` 验证退出。若PID信息不符立即停止，不使用批量杀Python或按端口杀进程脚本。

4. 重启需要的服务，检查ready；所有页面刷新重新登录、废弃旧请求后恢复。Java重启的跨代次幂等保证不属于D1内存方案。

## 内部接口落地

- `GET /health/ready`：200/503，`{"ready":true/false}`；busy时仍ready。
- `POST /internal/asr/transcriptions`：Bearer内部凭据；`X-ASR-Timeout-Ms` 1..120000；必须有Content-Length，不接受chunked上传；multipart requestId/locale/audio，未知或重复字段拒绝。
- Java内部客户端须发送确定长度请求体（最大6MiB），这不改变浏览器到Java的协议。
- 成功：requestId/text/durationMs/modelRevision四字段，revision同时冻结模型权重和领域提示解码配置。Java负责映射公开别名，例如whisper-small-cpu-int8-r1。
- 失败：requestId（尚未解析则null）/code/message。业务错误遵循最终稿。
- 已对齐mxy提交425a96c：非法内部参数HTTP503＋ASR_UNAVAILABLE，鉴权401＋ASR_UNAVAILABLE。Java均按调用配置错误映射503；用户表单错误仍由Java返回400，未新增公共错误。
- busy返回429 ASR_BUSY，Retry-After:2；该值是重试建议，不承诺任务两秒内结束。Java不得自动重试推理POST。
- 解码使用冻结领域提示 v2，强化“一号无人机起飞”及“一号”设备编号，并保留 Whisper 的低置信度温度回退。不同 requestId 的重复录音可能有小幅输出差异；同一幂等键由 Java 返回已缓存结果，不会再次推理。若改变提示词或解码参数，必须更新完整 `modelRevision` 并重新执行 Q01/Q02。
- 实际时长按完整解码并重采样的采样数向上取整；严格拒绝损坏包，不像离线冒烟脚本自动跳过坏包。E1 接受单音频轨、最多2声道、48kHz的 WebM/Opus、Ogg/Opus、MP4/AAC、WAV/PCM 与 MP3；容器、codec 和 MIME 必须一致。
- Python只做本机单槽保护，不持久化业务幂等；Java负责同键恢复、登录、权限、CSRF和缓存。
- 最多8个HTTP处理线程、读头10秒、请求体6MiB、解码960000采样点上限。D1无独立进程内存硬配额；原生解码卡死按人工恢复流程处理，不把线程timeout当成强制终止。

## 同一录音解码档位对比

在拿到可复用的短录音后，可在本目录运行 `benchmark_asr_profiles.py`。它只在内存中解码一次，比较 CPU 线程数与 beam 档位；同一线程档位下会交错不同 beam 的运行顺序并重复测量，以降低先后顺序和热缓存造成的偏差。不会启动控制链路、上传文件、写出识别文字或保存音频。输出包含音频时长、解码耗时、各次推理耗时、中位数、转写字符数及与 beam 5 的一致标记；转写只在内存中短暂使用，比较采用摘要值，不写入输出。

```powershell
$env:ASR_MODEL_PATH = (Resolve-Path '.\models\whisper-small').Path
& .\.venv\Scripts\python.exe .\benchmark_asr_profiles.py '<本地录音.mp3>' --threads 4,6 --beams 5,2 --repeats 1
```

beam 5 是对照基线；“结果与 beam 5 相同”不能代替人工确认识别内容正确。多线程档位会依次重新加载模型，推理重复次数为线程候选数 × beam 数 × repeats，耗时可能较长。先用 `--repeats 1` 快速筛选，再对候选配置用 `--repeats 2` 复测，并用多条典型中文命令核对准确率。已用同一条 10.24 秒录音覆盖“开始、暂停、继续、停止任务”四个指令；beam 2 两次测量中位数 12.287 秒，beam 5 为 15.860 秒，beam 2 对这四条的顺序识别与人工给定内容一致（忽略标点），约快 23%。服务默认已改为 beam 2 / 6线程。若改回 beam 5，需同步模型版本号。

## 前端

仅在前端本地环境或部署环境设置 `VITE_VOICE_ASR_ONLY=true`，重启Vite/重新构建。默认false不变。

- 唯一入口位于算法仿真工作区（`/?workspace=simulation`）右侧“语音控制”面板，不增加独立页面或侧边栏导航。旧`/asr`书签仅重定向到该工作区。
- 进入算法仿真工作区即可录音，不要求生成场景、启动算法实例或等待Unity就绪；原P0手工按钮保持独立。ASR-only隐藏旧意图输入。
- ASR-only始终调用真实Java转写接口，不受旧P1 Mock开关影响、不自动降级Mock。若Java返回test-fixture，显著标明不可用于真实验收。
- 58秒软停止，等待尾帧；140秒总等待；手动原键/Blob恢复最多10分钟；账号变化、卸载、退出清理；不存localStorage/Pinia。
- Chromium录音需要真实麦克风权限及localhost/HTTPS。E1 文件上传支持五种冻结容器，但不能代替浏览器物理麦克风实录验收。

## 真实模型HTTP冒烟

```powershell
& .\.venv\Scripts\python.exe .\smoke_real.py '<授权MP3绝对路径>' --model-path $env:ASR_MODEL_PATH --output '<仓库外私有结果JSON路径>'
```

脚本临时启动自己的ASR子进程，生成随机内部凭据不打印，测试真实MP3、内存转码WebM和静音，结束仅停止自己的子进程。结果包含识别全文，默认不提交Git。

若已知源录音损坏，可明确增加 `--normalize-damaged-source`：原MP3必须返回415；额外验证在内存显式重编码的MP3/WebM。此为诊断测试，不能声称原损坏文件识别成功，也不修改原文件或放宽服务端校验。
