# HyperQGC 地面站接入与硬件联调

平台入口：`/ground-station`。地面站独立于系统总览、算法仿真；不会把真实设备状态写进 Unity 仿真通道。
页面使用真实适配器快照，没有内置演示设备或假成功回执。设备未连接时显示离线和空值。

## 接入结构

```text
HyperQGC / 设备 MAVLink UDP
           ⇅
vehicle-gateway（pymavlink，UDP 解析、标识映射、命令白名单）
           ⇅ 私有 HTTP + X-Adapter-Token
Spring Boot /api/ground-station（登录、CSRF、管理员权限、会话控制租约、数据库审计）
           ⇅ 每秒快照；控制请求使用 POST
Vue 地面站（设备选择、定位、轨迹、遥测、视频和命令记录）
```

这条链路不依赖 ROS 在线，不切换现有 `COMMAND_DISPATCH_MODE`，也不经过公开的 mock 网关。
为避免混入现有 ROS/Unity 的权威数据，首版独立轮询地面站快照；未接入共享 RealtimeHub。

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
| 双向通信 | 只读验收阶段可关闭；控制联调时才开启 |
| 本地监听端口（HyperQGC 接收命令） | 14551 |

多设备必须为每个源车辆配置确定的反向路由。本例为第二台设备保留 14556；这不是已验证的硬件配置。
若不同设备共享一个反向监听端口，必须先证明 HyperQGC 根据 MAVLink target_system 正确路由，不能假定它会这样做。
源系统 ID 254、组件 ID 190 属于适配器；硬件组需确认与现场其他地面站身份无冲突。

## 页面操作与控制边界

管理员点击“申请控制”获取当前设备 30 秒会话租约；页面每 10 秒续租。切换设备、离开页面会尝试释放，页面关闭时由服务端到期释放。
这是平台内会话互斥，不会锁住外部 HyperQGC、遥控器或飞控控制权。联调时必须约定实际控制权归属。
默认后端和适配器都关闭控制，且设备 commands 白名单为空。只读阶段不能通过页面按钮直接启用控制。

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
- 页面局部投影显示实际经纬度与最近最多 500 个轨迹点，不显示虚构海岸；正式地理底图待确认地图服务与坐标体系后接入。
- 视频独立配置；当前未实现 RTSP 转码或 WebRTC 会话网关。

## 验证与联调顺序

```powershell
vehicle-gateway/.venv/Scripts/python.exe -m unittest discover -s vehicle-gateway -p test_gateway.py -v
backend/mvnw.cmd -f backend/pom.xml '-Dtest=GroundStationServiceTests,GroundStationSecurityTests' test
npm --prefix frontend test
npm --prefix frontend run build
```

1. 无硬件时检查适配器连接、未知设备丢弃、错误CRC丢弃、断连与重连。
2. 单设备只读：核对 sysid/componentId、经纬度、相对高度、电量、数据过期状态。
3. 单设备台架/SITL：只开放一条现场认可的命令，核对目标、ACK、实际状态与审计记录。
4. 再验证多设备隔离、HyperQGC 双向转发、多个平台会话抢占、断网及未知结果处理。
5. 最后接入真实视频与具体设备的专有命令。

本地测试使用合成 MAVLink 帧与回环 UDP，不能替代 HyperQGC 实际收发或真机验收。
