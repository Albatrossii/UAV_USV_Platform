# HyperQGC 地面站接入与硬件联调

## 网页地面站

登录平台后进入独立入口 `/ground-station`。地面站和系统总览共用平台设备、实时遥测和当前设备选择。系统总览可查看同一账号在本机浏览器保存的航点草稿。设备控制从系统总览进入，飞行监控读取同一运行时的控制记录。

| 工作区 | 当前功能 | 使用条件 |
| --- | --- | --- |
| 任务规划 | 地图点选起飞点、航点、兴趣点，绘制多边形围栏，添加集结点，生成矩形往返航线。起飞点和航点支持高度及水平航段距离 | 草稿按登录账号保存在当前浏览器 |
| 航线预览 | 点位间预计距离、按设定巡航速度估算时间、相对高度预览、返回航线起点 | 计算用于本地规划，实际地形与飞行耗时需要现场确认 |
| 航点演练 | 校验任务后上传至本机演练，确认后模拟起飞。地面站和系统总览共用任务编号、执行进度和结果 | 同一标签页及登录账号内共享状态，刷新可恢复 |
| 多机任务 | 分别编排两台模拟设备的任务，确认两份任务后同时开始，每台分别显示航点进度和结果 | 草稿按登录账号保存，演练状态可在同一标签页刷新恢复 |
| 任务文件 | 导入和导出平台 `.ground-plan.json`，导入和导出兼容子集的 QGroundControl `.plan` | 兼容直线航点、起飞、兴趣点、单个包含型多边形围栏及集结点，遇到不兼容的数据会提示 |
| 飞控任务回读 | 按类型读取设备已保存的航线、围栏和集结点。地图预览可定位点，并可导出 MAVLink 原始项 | 管理员、已启用的适配器和经配置验证的 MAVLink 2 设备端点 |
| 飞行监控 | 展示平台设备、定位、轨迹和运行时控制记录。已配置的视频源可查看画面 | 平台监测与实时链路可用；所选设备视频与飞控回读需要适配器映射 |
| 平台云台 | 在飞行监控中切换平台独立光电源，查看更新的 JPEG 画面。适配器开放时可按住方向操作、松开停止或回中 | 视频与控制是两条独立链路。控制还要求管理员、控制开关和适配器指令白名单 |

### 离线高清底图

地面站支持使用本机离线地图包，在覆盖区内按包内原始缩放层级显示。应选择带有工作区域原始清晰度的卫星影像；需要在卫星图上同时看街道名称时，使用带道路注记的混合影像。验收时可在包内最高层级检查实际街道、建筑轮廓和图像署名。

从底图菜单选择「全球卫星概览」时，NASA Blue Marble 影像按比例铺满地图区域。宽屏视野可上下拖动以查看边缘地区。全球影像和另行安装的离线包均从平台同源读取本地文件，断开外网后仍可使用。[NASA Blue Marble](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/base-topography-bathymetry/)

原软件的「离线地图」支持按区域与层级保存瓦片并导出 `.qgctiledb`。当前找到的本机缓存只有 Z2–Z7 概览瓦片。街道级显示需要更高原生层级的地图包。可使用原软件导出的兼容包，或经授权的 Web Mercator 栅格 `.mbtiles`。影像授权范围和署名按供应方要求执行。[QGroundControl 离线地图](https://docs.qgroundcontrol.com/Stable_V4.3/zh/qgc-user-guide/settings_view/offline_maps.html) [MBTiles 规范](https://github.com/mapbox/mbtiles-spec/blob/master/1.3/spec.md) [Microsoft 地图内容条款](https://www.microsoft.com/en-us/servicesagreement)

在仓库根目录执行检查或导入，示例路径、名称和署名替换为实际地图包的信息：

```powershell
python scripts/import-offline-ground-map.py "F:\Maps\area.qgctiledb" --inspect --provider "Bing Hybrid"
python scripts/import-offline-ground-map.py "F:\Maps\area.qgctiledb" --provider "Bing Hybrid" --kind hybrid --name "本地卫星地图" --attribution "影像提供方要求的署名"
python scripts/import-offline-ground-map.py "F:\Maps\area.mbtiles" --kind satellite --attribution "影像提供方要求的署名"
```

QGC 包可选择 `Bing Hybrid`（`hybrid`）、`Bing Satellite`（`satellite`）或 `Bing Road`（`street`）。省略检查命令的 `--provider` 可查看包内图源。检查结果中的 `tilesByZoom` 是原有瓦片数，最高层级的外接范围可能包含缺瓦片的区域。[Bing Maps 瓦片投影说明](https://learn.microsoft.com/en-us/bingmaps/articles/bing-maps-tile-system/)

导入会将原始影像及清单放到 `frontend/public/ground-station/offline-map/`。开发环境刷新地面站即可读取，已有构建需要重新构建前端，或在前端静态服务目录部署同样的 `ground-station/offline-map/`。地图包数据默认留在本机，Git 忽略该目录。应在具备地图包授权的内网或本机部署中提供这些文件。

联网打开地面站时，主地图默认使用高德官方网页嵌入显示重庆南岸卫星实景，双击地图可放大。点击「切换规划地图」或选用航点工具可进入坐标地图。通过左上角底图菜单可再次选择卫星实景或全球卫星概览。菜单仅在安装有效离线包时显示对应的区域图层。[高德嵌入地图视野](https://lbs.amap.com/api/uri-api/guide/embedded-map/map-view)

在线街道图层默认从 OpenStreetMap 按当前视野请求。有内部底图服务时，通过 `VITE_GROUND_STATION_XYZ_TILES` 设置 `{z}/{x}/{y}` 模板，通过 `VITE_GROUND_STATION_XYZ_ATTRIBUTION` 标注来源，然后重启或重新构建前端。[OpenStreetMap 瓦片使用政策](https://operations.osmfoundation.org/policies/tiles/)

完整保存本地草稿请用平台 JSON。导出 QGC `.plan` 时，已导入的任务按源文件保留固件、载具、起飞位置和指令参数。新建任务需确认固件、载具类型和起飞位置（含海拔）。「规划返回航线起点」与飞控返航语义不同，启用时请保留平台 JSON。实际 HyperQGC 文件兼容性须使用厂商版本离线验证。[QGroundControl Plan 格式](https://docs.qgroundcontrol.com/Stable_V4.3/en/qgc-dev-guide/file_formats/plan.html)

### 航点演练验收

1. 在地面站设置起飞点、起飞高度和首段水平距离，再设置至少一个航点。起飞点缺失、相邻航点重合或参数不合法时，上传入口会提示原因。
2. 点击「上传到演练」并核对接收状态与演练编号。重复上传同一份已接收的草稿会沿用编号。可模拟飞完全程，也可在选中的航点结束。
3. 在演练途中切换至系统总览或刷新当前标签页，核对编号、当前阶段和已到达航点数。返回地面站后可中止，页面会保留最后的位置、距离、进度和结果。
4. 修改草稿后，已确认的任务版本仍保留，本次执行继续采用原版本。新任务需要重新上传。演练状态按当前账号保存在本标签页，草稿继续按账号保存在浏览器。

### 多机任务演练

1. 在地面站顶部打开「多机任务」，点击第一台模拟设备的卡片，在地图上设置起飞点、航点和高度。再切换第二张卡片编辑另一条航线。两条航线在地图上以青色和紫色显示。
2. 两份任务通过检查后，点击「确认两份任务」，再点击「同时开始演练」。两台模拟设备使用相同的开始时间，各自计算航点到达和完成进度。
3. 可以在地面站切换视图或刷新当前标签页后继续查看。演练中修改草稿会保留本次确认的航线，下次开始需要重新确认。中止时已完成的设备保留完成结果。

多机任务只在浏览器内演练。真实设备的遥测和任务回读仍在「飞行监控」区域。

### 飞控回读联调

1. 保持 `GROUND_STATION_CONTROL_ENABLED=false` 和设备的空指令白名单。在适配器与平台后端的启动环境同时设置 `GROUND_STATION_MISSION_READ_ENABLED=true`，在 `vehicle-gateway/config.local.json` 只对已核实的设备设置 `missionReadEnabled: true`。
2. 与硬件组核对设备的 `systemId`、`componentId` 和对端 **实际发送 MAVLink 2 心跳与计划回复**的 IPv4 地址和 UDP 端口。一台设备通过 HyperQGC 转发时，先确认应用能双向转发该设备的计划协议消息。
3. 使用管理员账号在飞行监控中选中设备，再选航线、围栏或集结点并点击「读取飞控」。回读预览与当前草稿分开。协议请求只读取设备已有内容，具备独立的超时、来源校验和条目上限。

回读不改写设备计划。任务下发、厂商特有批量操作、编队和串口扩展仍需实际型号、固件、协议和台架验证。[MAVLink 2 计划协议](https://mavlink.io/en/services/mission.html#download-a-plan-from-the-vehicle)

云台沿用[光电视觉的现有网关配置](gimbal-camera-integration.md)。当前实现接的是平台光电源，不会根据飞行监控的选中设备猜测摄像头归属。海康等其他型号需先确认设备型号及其可用接口。

## 平台遥测适配器参考

下文记录独立 MAVLink 适配器的配置及原有接口。当前地面站从适配器获取回读能力和设备视频源，实机设备控制沿用系统总览的运行时链路。现有 ROS 接口未定义航点任务上传与执行。

## 接入结构

```text
HyperQGC / 设备 MAVLink UDP
           ⇅
vehicle-gateway（pymavlink，UDP 解析、标识映射、命令白名单）
           ⇅ 私有 HTTP + X-Adapter-Token
Spring Boot /api/ground-station（登录、CSRF、管理员权限、会话控制租约、数据库审计）
           ⇅ 快照接口；控制请求使用 POST
授权的遥测客户端
```

这条链路不依赖 ROS 在线，不切换现有 `COMMAND_DISPATCH_MODE`，也不经过公开的 mock 网关。
遥测快照使用独立接口，未接入共享 RealtimeHub。

## 首次启动：先只读

在仓库根目录执行：

```powershell
python -m venv vehicle-gateway/.venv
vehicle-gateway/.venv/Scripts/python.exe -m pip install -r vehicle-gateway/requirements.txt
Copy-Item vehicle-gateway/config.example.json vehicle-gateway/config.local.json
```

编辑 `config.local.json` 的设备列表：

- `deviceCode`：平台业务编号，例如 `uav-01`，必须唯一。
- `systemId/componentId`：从硬件组或 HyperQGC 实际消息中确认，组合必须唯一。
- `type`：`UAV` 或 `USV`；不能从业务编号自动推断设备身份。
- `peerHost/peerPort`：HyperQGC 的 IPv4 与反向监听端口。不会自动学习控制目标地址。
- `commands`：首轮保持 `[]`。这是现场确认后的操作白名单，不是软件自动发现的能力。
- `missionReadEnabled`：默认 `false`。仅在确认实际 MAVLink 2 回包端点及设备支持后逐台打开。
- `videoUrl`：可选，填写浏览器可直接播放的 HTTP(S) 视频源。原始 RTSP、WebRTC 信令需另接媒体网关，不能直接填入 video 标签。

在启动适配器和后端的两个终端中设置相同的私密令牌（至少 32 字符）。不要把实际令牌提交到仓库或放入命令行参数：

```powershell
# 两个进程必须继承相同的 GROUND_STATION_TOKEN 环境变量。
# 示例仅展示变量名，实际值由本机私密配置/环境提供。
$env:GROUND_STATION_ENABLED = 'true'
$env:GROUND_STATION_GATEWAY_URL = 'http://127.0.0.1:18089'
$env:GROUND_STATION_CONTROL_ENABLED = 'false'
```

运行适配器：

```powershell
vehicle-gateway/.venv/Scripts/python.exe vehicle-gateway/gateway.py --config vehicle-gateway/config.local.json
```

也可在同一私密环境下执行 `npm run dev:groundstation`，启动脚本会检查配置、Python 环境与令牌。

按原有方式启动/重启后端（加载上述环境变量）与前端。后端 Flyway 自动执行 `V22`，建立独立地面站指令审计表。
默认 HTTP 只监听 `127.0.0.1:18089`，UDP 只监听 `127.0.0.1:14555`。跨主机部署时显式修改绑定地址和防火墙规则。
令牌仅用于适配器 HTTP；本版 UDP 没有启用 MAVLink 签名校验，应部署在受控联调网络。

## HyperQGC 配置

安装包内恢复出的界面支持 TCP/UDP 转发与 UDP 双向通信。实际运行中的配置仍需硬件组验证。
同机单设备示例：

| 项目 | 示例 |
| --- | --- |
| 源设备 | 实际 sysid=1 的设备 |
| 消息 | 所有数据转发 |
| 协议 | UDP |
| 目标地址 | 127.0.0.1 |
| 目标端口（适配器接收） | 14555 |
| 双向通信 | 仅监测遥测时可关闭。飞控任务回读需要请求和回复能双向转发 |
| 本地监听端口（转发端接收回读请求） | 14551 |

多设备必须为每个源车辆配置确定的反向路由。本例为第二台设备保留 14556；这不是已验证的硬件配置。
若不同设备共享一个反向监听端口，必须先证明 HyperQGC 根据 MAVLink target_system 正确路由，不能假定它会这样做。
源系统 ID 254、组件 ID 190 属于适配器；硬件组需确认与现场其他地面站身份无冲突。

## 遥测适配器 API 的控制边界

平台控制 API 要求管理员取得当前设备的 30 秒会话租约。客户端可续租或显式释放，服务端会回收过期租约。
这是平台内会话互斥，不会锁住外部 HyperQGC、遥控器或飞控控制权。联调时必须约定实际控制权归属。
默认后端和适配器都关闭控制，且设备 `commands` 白名单为空。原版客户端会话的权限由会话服务单独管理。

硬件组确认后，在两个进程中明确设置 `GROUND_STATION_CONTROL_ENABLED=true` 并重启；再给相应设备配置白名单：

| 平台命令 | MAVLink COMMAND_LONG | 首版行为 |
| --- | --- | --- |
| UAV_RETURN / USV_RETURN | MAV_CMD_NAV_RETURN_TO_LAUNCH (20) | 下发返航请求 |
| UAV_LAND | MAV_CMD_NAV_LAND (21) | 下发降落请求 |
| UAV_TAKEOFF | MAV_CMD_NAV_TAKEOFF (22) | 必须已有解锁心跳；高度 1–120 米；不自动解锁或切模式 |

悬停、无人艇定点保持、前往目标、停止推进暂不启用；应按具体飞控/艇控协议确认后扩展。
起飞/降落的高度基准与具体固件前置模式仍需现场确认，不支持一键编队或自动安全策略。
首版控制只对心跳明确声明 ArduPilot 的 Copter（旋翼机）/Rover（艇或地面车）开放；PX4、固定翼、未知固件仅接收遥测。
ArduCopter 起飞还要求心跳处于 GUIDED（custom_mode=4）且已解锁；LAND 的 COMMAND_LONG 用于切换 LAND 模式，不作为指定坐标降落。
命令语义依据 [ArduPilot 官方 Guided 命令说明](https://ardupilot.org/dev/docs/copter-commands-in-guided-mode.html)，现场仍需核对实际固件版本。

指令记录持久化到 `ground_station_command`，先落库再下发，以 `clientRequestId` 去重。
`ACK_ACCEPTED` 只表示设备接受命令；不显示“动作完成”。`IN_PROGRESS` 为设备报告执行中。
30 秒没有回执显示 `UNKNOWN`，不自动重发，并锁住该设备的新命令；必须由现场核对后重新整理适配器状态。
为降低 MAVLink 无 UUID 回执的混淆，单设备串行下发并设置 30 秒冷却期。重启适配器前必须确认没有未完成命令。
命令缓存上限 1024 条；达到上限后拒绝新命令，现场归档并核对后再重启，数据库审计不会被清空。

## 遥测与地图

- HEARTBEAT 判断在线，5 秒超时。
- GLOBAL_POSITION_INT 提供经纬度、海拔、相对起飞点高度、地速、航向；分别按标准单位换算。
- SYS_STATUS 提供电量与电压；GPS_RAW_INT 提供定位类型和卫星数。
- 各组遥测分别判断 5 秒新鲜度；只有心跳不能让旧位置/电量变成新数据。
- 快照返回实际经纬度与最近最多 500 个轨迹点，浏览器将新鲜定位和轨迹叠加到地面站底图。
- 视频独立配置；当前未实现 RTSP 转码或 WebRTC 会话网关。

## 验证与联调顺序

```powershell
vehicle-gateway/.venv/Scripts/python.exe -m unittest discover -s vehicle-gateway -p test_mission_read.py -v
backend/mvnw.cmd -f backend/pom.xml '-Dtest=GroundStationServiceTests,GroundStationSecurityTests' test
npm --prefix frontend test
npm --prefix frontend run build
```

1. 逐台核对平台设备编号、在线状态和新鲜遥测，确认地面站与系统总览选中同一台设备。记录设备连接、坐标和电量的验收结果。
2. 针对已知的飞控航线、围栏和集结点核对回读条目数、经纬度和导出数据。切换设备后确认回读结果只关联当前设备。
3. 在回读等待期间切换设备或断开连接，核对先前的预览是否清除、迟到响应是否忽略，以及恢复连接后能否重新读取。
4. 对配置了视频源的设备，核对画面归属、断开提示和恢复效果。

本地测试使用合成 MAVLink 帧与回环 UDP，不能替代 HyperQGC 实际收发或真机验收。
