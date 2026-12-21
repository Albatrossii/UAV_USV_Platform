"""MAVLink UDP adapter. Device traffic requires explicit telemetry or command opt-in.

HTTP is private to Spring Boot (shared token). Configuration, identity mapping,
and command allowlists are operator-owned. Start with commands=[] for telemetry.
"""
import argparse
import copy
import hmac
import json
import math
import os
import socket
import threading
import time
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from pymavlink.dialects.v20 import ardupilotmega as mav
from flight_controller import FlightController, FcuError
from mission_read import MissionRead, MissionReadError, MISSION_TYPES, READ_RESPONSES, is_mavlink2


class Gateway:
    def __init__(self, config, token, clock=time.monotonic):
        if len(token) < 32:
            raise ValueError('GROUND_STATION_TOKEN must contain at least 32 characters')
        self.config, self.token, self.clock = config, token, clock
        self.lock = threading.RLock()
        self.mission_condition = threading.Condition(self.lock)
        self.active_mission_read = None
        self.mission_cooldowns = {}
        self.stop = threading.Event()
        self.commands = {}
        self.devices = {}
        self.identity_codes = {}
        self.peer_codes = {}
        self.parsers = {}
        self.sock = None
        self.last_error = None
        self.next_gcs_heartbeat = 0
        self.sender = mav.MAVLink(None, srcSystem=config.get('sourceSystem', 254),
                                  srcComponent=config.get('sourceComponent', 190))
        for item in config['devices']:
            key = (item['systemId'], item.get('componentId', 1))
            code = item['deviceCode']
            peer = (item['peerHost'], item['peerPort'])
            if code in self.devices or peer in self.peer_codes:
                raise ValueError('Duplicate device identity')
            if not (1 <= key[0] <= 255 and 1 <= key[1] <= 255) or key[0] == self.sender.srcSystem:
                raise ValueError('Invalid or conflicting MAVLink identity')
            if item['type'] not in ('UAV', 'USV'):
                raise ValueError('Unsupported vehicle type')
            socket.inet_aton(item['peerHost'])  # fixed IPv4 peer; never learn control targets from packets
            if not 1024 <= item['peerPort'] <= 65535:
                raise ValueError('Invalid peer port')
            self.devices[code] = {'config': item, 'heartbeat': None, 'missionHeartbeat': None, 'seen': {}, 'values': {},
                                  'trajectory': deque(maxlen=500), 'lastTrack': 0}
            self.identity_codes.setdefault(key, []).append(code)
            self.peer_codes[peer] = code

        self.fcu = FlightController(self)

    def ingest(self, message, now=None, device_code=None, *, peer=None):
        now = self.clock() if now is None else now
        key = (message.get_srcSystem(), message.get_srcComponent())
        with self.lock:
            if device_code is None and peer is not None:
                device_code = self.peer_codes.get(peer)
            if device_code is None:
                matches = self.identity_codes.get(key, [])
                device_code = matches[0] if len(matches) == 1 else None
            d = self.devices.get(device_code)
            if not d or key != (d['config']['systemId'], d['config'].get('componentId', 1)):
                return
            kind = message.get_type()
            if peer == self._configured_peer(d):
                self.fcu.offer(device_code, message)
            if kind in READ_RESPONSES:
                if self.active_mission_read is not None:
                    self.active_mission_read.offer(message, peer)
                return
            v = d['values']
            if kind == 'HEARTBEAT':
                # Ignore GCS heartbeats and require an actual autopilot component.
                if message.autopilot == mav.MAV_AUTOPILOT_INVALID or message.type == mav.MAV_TYPE_GCS:
                    return
                d['heartbeat'] = now
                if peer == self._configured_peer(d):
                    d['missionHeartbeat'] = (peer, now) if is_mavlink2(message) else None
                v.update(armed=bool(message.base_mode & mav.MAV_MODE_FLAG_SAFETY_ARMED),
                         customMode=message.custom_mode, autopilot=message.autopilot, vehicleType=message.type)
            elif kind == 'GLOBAL_POSITION_INT':
                valid = (-900000000 <= message.lat <= 900000000 and -1800000000 <= message.lon <= 1800000000
                         and not (message.lat == 0 and message.lon == 0))
                v.update(latitude=message.lat / 1e7, longitude=message.lon / 1e7,
                         altitudeMslM=message.alt / 1000, relativeAltitudeM=message.relative_alt / 1000,
                         speedMps=math.hypot(message.vx, message.vy) / 100,
                         headingDeg=None if message.hdg == 65535 else message.hdg / 100,
                         positionValid=valid)
                if valid and now - d['lastTrack'] >= 1:
                    d['trajectory'].append([v['longitude'], v['latitude']])
                    d['lastTrack'] = now
            elif kind == 'SYS_STATUS':
                v.update(batteryPercent=message.battery_remaining if message.battery_remaining >= 0 else None,
                         batteryVoltage=message.voltage_battery / 1000 if message.voltage_battery != 65535 else None)
            elif kind == 'GPS_RAW_INT':
                v.update(gpsFix=message.fix_type, satellites=None if message.satellites_visible == 255 else message.satellites_visible)
            elif kind == 'ATTITUDE':
                v.update(rollDeg=math.degrees(message.roll), pitchDeg=math.degrees(message.pitch))
            elif kind == 'COMMAND_ACK':
                if getattr(message, 'target_system', 0) not in (0, self.sender.srcSystem):
                    return
                if getattr(message, 'target_component', 0) not in (0, self.sender.srcComponent):
                    return
                pending = next((c for c in self.commands.values() if c['deviceCode'] == d['config']['deviceCode']
                                and c['mavCommand'] == message.command and c['status'] in ('SENT', 'IN_PROGRESS')), None)
                if pending:
                    if message.result == mav.MAV_RESULT_ACCEPTED:
                        pending.update(status='ACK_ACCEPTED', detail='设备已接受；动作是否完成仍需遥测确认')
                    elif message.result == mav.MAV_RESULT_IN_PROGRESS:
                        pending.update(status='IN_PROGRESS', detail='设备报告执行中')
                    else:
                        pending.update(status='REJECTED', detail='设备拒绝，MAV_RESULT=' + str(message.result))
            else:
                return
            d['seen'][kind] = now

    def snapshot(self):
        with self.lock:
            now = self.clock()
            devices = []
            for d in self.devices.values():
                c, v = d['config'], copy.deepcopy(d['values'])
                online = d['heartbeat'] is not None and now - d['heartbeat'] <= 5
                age = lambda kind: round((now - d['seen'][kind]) * 1000) if kind in d['seen'] else None
                # Fresh heartbeat does not make old position/battery data fresh.
                for kind, fields in [('GLOBAL_POSITION_INT', ['latitude','longitude','altitudeMslM','relativeAltitudeM','speedMps','headingDeg']),
                                     ('SYS_STATUS', ['batteryPercent','batteryVoltage']),
                                     ('GPS_RAW_INT', ['gpsFix','satellites']), ('ATTITUDE', ['rollDeg','pitchDeg'])]:
                    if not online or age(kind) is None or age(kind) > 5000:
                        for field in fields:
                            v[field] = None
                v['positionValid'] = bool(online and age('GLOBAL_POSITION_INT') is not None
                                          and age('GLOBAL_POSITION_INT') <= 5000 and v.get('positionValid'))
                devices.append(dict(v, deviceCode=c['deviceCode'], displayName=c.get('displayName',c['deviceCode']), type=c['type'], systemId=c['systemId'],
                                    componentId=c.get('componentId',1), online=online,
                                    heartbeatAgeMs=age('HEARTBEAT'), positionAgeMs=age('GLOBAL_POSITION_INT'),
                                    supportedCommands=c.get('commands',[]) if online and self.control_enabled() and self.control_compatible(d) else [],
                                    missionReadEnabled=self._mission_read_opted_in(d) and self._mission_peer_available(d, now),
                                    missionUploadEnabled=self.can_write(d, 'missionUploadEnabled'),
                                    missionExecutionEnabled=self.can_write(d, 'missionExecutionEnabled'),
                                    videoUrl=c.get('videoUrl',''), trajectory=list(d['trajectory'])))
                for field, value in list(devices[-1].items()):
                    if isinstance(value, float) and not math.isfinite(value):
                        devices[-1][field] = None
            for command in self.commands.values():
                if command['status'] in ('SENT','IN_PROGRESS') and now - command['_sent'] > 30:
                    command.update(status='UNKNOWN',detail='回执超时，执行结果未知；未自动重发')
            return {'adapterOnline': self.sock is not None and not self.stop.is_set(),
                    'controlEnabled': self.control_enabled(), 'protocol':'MAVLink / ardupilotmega',
                    'udpPort':self.config['udpPort'], 'devices':devices,
                    'commands':[{k:v for k,v in c.items() if not k.startswith('_')} for c in self.commands.values()],
                    'detail':self.last_error or ('已接入 %d 台设备的实时遥测' % sum(d['online'] for d in devices)
                                                if any(d['online'] for d in devices) else '等待已配置设备的心跳与遥测')}

    @staticmethod
    def control_enabled():
        return os.environ.get('GROUND_STATION_CONTROL_ENABLED') == 'true'

    @staticmethod
    def _configured_peer(device):
        return device['config']['peerHost'], device['config']['peerPort']

    @staticmethod
    def _mission_read_opted_in(device):
        return (os.environ.get('GROUND_STATION_MISSION_READ_ENABLED') == 'true'
                and device['config'].get('missionReadEnabled') is True)

    def _mission_peer_available(self, device, now):
        heartbeat = device['missionHeartbeat']
        return (self.sock is not None and not self.stop.is_set()
                and heartbeat is not None and heartbeat[0] == self._configured_peer(device)
                and 0 <= now - heartbeat[1] <= 5)

    def read_mission(self, request):
        if (not isinstance(request, dict) or request.keys() != {'deviceCode', 'type'}
                or not isinstance(request['deviceCode'], str) or not isinstance(request['type'], str)
                or request['type'] not in MISSION_TYPES):
            raise MissionReadError(400, '无效的设备编号或计划类型。')
        device_code, plan_kind = request['deviceCode'], request['type']
        mission_type = MISSION_TYPES[plan_kind]

        with self.mission_condition:
            identity = next((key for key, d in self.devices.items() if d['config']['deviceCode'] == device_code), None)
            if identity is None or not self._mission_read_opted_in(self.devices[identity]):
                raise MissionReadError(403, '该设备未启用计划读取。')
            device = self.devices[identity]
            if not self._mission_peer_available(device, self.clock()):
                raise MissionReadError(409, '配置的设备端点没有新鲜的 MAVLink 2 心跳。')
            if self.active_mission_read is not None or self.fcu.transfers or any(
                    job.get("status") == "RUNNING" for job in self.fcu.jobs.values()):
                raise MissionReadError(409, '正在读取设备计划，请稍后再试。')
            cooldown_key = (identity, mission_type)
            if time.monotonic() < self.mission_cooldowns.get(cooldown_key, 0):
                raise MissionReadError(409, '设备计划读取刚结束，等待上一轮数据退出链路后重试。')

            peer = self._configured_peer(device)
            active_socket = self.sock
            config = device['config']
            source = config['systemId'], config.get('componentId', 1)
            download = MissionRead(self.mission_condition, self.sender, source, peer, mission_type)

            def send(packet):
                if (self.sock is not active_socket or self._configured_peer(device) != peer
                        or not self._mission_read_opted_in(device)
                        or not self._mission_peer_available(device, self.clock())):
                    raise MissionReadError(409, '设备计划读取链路已中断。')
                data = packet.pack(self.sender)
                self.sender.seq = (self.sender.seq + 1) % 256
                try:
                    active_socket.sendto(data, peer)
                except OSError as error:
                    raise MissionReadError(502, '计划读取报文发送失败。') from error

            self.active_mission_read = download
            try:
                items = download.download(send)
                return {'deviceCode': device_code, 'type': plan_kind, 'items': items}
            finally:
                # MAVLink has no transaction ID. Let delayed replies drain before
                # another transfer of the same plan type from the same peer.
                self.mission_cooldowns[cooldown_key] = time.monotonic() + 2
                self.active_mission_read = None

    def can_write(self, device, capability):
        return (self.control_enabled() and self._mission_read_opted_in(device)
                and self._mission_peer_available(device, self.clock())
                and device['config'].get(capability) is True)

    @staticmethod
    def control_compatible(d):
        # COMMAND_LONG altitude/current-location semantics below are for ArduPilot
        # Copter/Rover. Other stacks can provide telemetry but need a separate command profile.
        v = d['values']
        types = (2,3,4,13,14,15) if d['config']['type']=='UAV' else (10,11)
        return v.get('autopilot') == mav.MAV_AUTOPILOT_ARDUPILOTMEGA and v.get('vehicleType') in types

    def send_command(self, request):
        command_id = str(uuid.UUID(request['commandId']))
        with self.lock:
            if command_id in self.commands:
                previous = self.commands[command_id]
                if previous['_request'] != request:
                    raise ValueError('Command ID reused with different content')
                return {k:v for k,v in previous.items() if not k.startswith('_')}
            d = next((x for x in self.devices.values() if x['config']['deviceCode']==request['deviceCode']),None)
            if not self.control_enabled() or not d or not self.sock:
                raise ValueError('Control is disabled or device is not configured')
            if len(self.commands) >= 1024:
                raise ValueError('Command journal full; archive and restart adapter before continuing')
            now = self.clock()
            if d['heartbeat'] is None or now - d['heartbeat'] > 5:
                raise ValueError('Device heartbeat is stale')
            if not self.control_compatible(d):
                raise ValueError('Firmware/vehicle command profile is not supported')
            # An unresolved command blocks subsequent commands for that vehicle. MAVLink ACK has no UUID.
            if any(c['deviceCode']==request['deviceCode'] and c['status'] in ('SENT','IN_PROGRESS','UNKNOWN') for c in self.commands.values()):
                raise ValueError('Previous command unresolved; operator reconciliation required')
            if any(c['deviceCode']==request['deviceCode'] and now-c['_sent']<30 for c in self.commands.values()):
                raise ValueError('Command cooldown active; avoiding ambiguous duplicate MAVLink ACKs')
            action = request['command']
            if action not in d['config'].get('commands',[]):
                raise ValueError('Command is not enabled for this device')
            allowed = {'UAV_RETURN':20,'UAV_LAND':21,'UAV_TAKEOFF':22}
            if d['config']['type']=='USV':
                allowed = {'USV_RETURN':20}
            if action not in allowed:
                raise ValueError('Command is not implemented; mode/propulsion semantics require hardware agreement')
            params = [0.0]*7
            if action == 'UAV_TAKEOFF':
                altitude = float(request.get('altitudeM',0))
                if not math.isfinite(altitude) or not 1 <= altitude <= 120 or not d['values'].get('armed') or d['values'].get('customMode') != 4:
                    raise ValueError('Takeoff requires armed ArduCopter GUIDED mode and altitude in [1,120] m')
                params[6] = altitude
            if action in ('UAV_TAKEOFF','UAV_LAND'):
                params[3] = float('nan')  # retain current yaw; ArduCopter LAND command switches to LAND mode
            command = allowed[action]
            packet = self.sender.command_long_encode(d['config']['systemId'],d['config'].get('componentId',1),command,0,*params)
            data = packet.pack(self.sender)
            self.sender.seq = (self.sender.seq+1)%256
            row = {'commandId':command_id,'deviceCode':request['deviceCode'],'command':action,'mavCommand':command,
                   'status':'SENT','detail':'已下发，等待设备回执；未确认动作完成','_sent':now,'_request':copy.deepcopy(request)}
            self.commands[command_id] = row
            try:
                self.sock.sendto(data,(d['config']['peerHost'],d['config']['peerPort']))
            except OSError:
                row.update(status='UNKNOWN',detail='发送异常，结果未知；未自动重发')
            return {k:v for k,v in row.items() if not k.startswith('_')}

    def send_gcs_heartbeat(self):
        with self.lock:
            now=self.clock()
            if not self.sock or now<self.next_gcs_heartbeat:return
            self.next_gcs_heartbeat=now+1
            for device in self.devices.values():
                config=device['config']
                if config.get('gcsHeartbeatEnabled') is not True:continue
                packet=self.sender.heartbeat_encode(mav.MAV_TYPE_GCS,mav.MAV_AUTOPILOT_INVALID,0,0,mav.MAV_STATE_ACTIVE)
                data=packet.pack(self.sender);self.sender.seq=(self.sender.seq+1)%256
                try:self.sock.sendto(data,(config['peerHost'],config['peerPort']))
                except OSError:self.last_error='地面站心跳发送失败'

    def receive(self):
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            # An offline Windows UDP peer must not terminate the receiver.
            if hasattr(socket, 'SIO_UDP_CONNRESET'):
                sock.ioctl(socket.SIO_UDP_CONNRESET, False)
            sock.bind((self.config.get('udpBind','127.0.0.1'),self.config['udpPort']))
            sock.settimeout(.5)
            self.sock = sock
            try:
                while not self.stop.is_set():
                    self.send_gcs_heartbeat()
                    try:
                        data, peer = sock.recvfrom(65535)
                        # Only explicitly configured forwarding hosts may supply telemetry/ACKs.
                        if peer[0] not in {d['config']['peerHost'] for d in self.devices.values()}:
                            continue
                        if peer not in self.parsers and len(self.parsers) >= 64:
                            continue
                        parser = self.parsers.setdefault(peer,mav.MAVLink(None))
                        parser.robust_parsing = True
                        for message in parser.parse_buffer(data) or []:
                            key = (message.get_srcSystem(), message.get_srcComponent())
                            code = self.peer_codes.get(peer)
                            if code is None:
                                matches = [candidate for candidate in self.identity_codes.get(key, [])
                                           if self.devices[candidate]['config']['peerHost'] == peer[0]]
                                code = matches[0] if len(matches) == 1 else None
                            if code is not None:
                                self.ingest(message, device_code=code, peer=peer)
                    except socket.timeout:
                        pass
                    except ConnectionResetError as error:
                        if getattr(error, 'winerror', None) != 10054:
                            raise
                    except (ValueError, mav.MAVError):
                        self.last_error = '丢弃无法解析的 MAVLink 数据'
            finally:
                self.sock = None


def handler(gateway):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # Never log shared tokens or command payloads.

        def respond(self, status, body):
            data = json.dumps(body,allow_nan=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type','application/json; charset=utf-8')
            self.send_header('Cache-Control','no-store')
            self.send_header('Content-Length',str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def authorized(self):
            if not hmac.compare_digest(self.headers.get('X-Adapter-Token',''),gateway.token):
                self.respond(401,{'detail':'Unauthorized'})
                return False
            return True

        def do_GET(self):
            if self.authorized():
                if self.path=='/status':self.respond(200,gateway.snapshot())
                elif self.path.startswith('/fcu/status/'):
                    try:self.respond(200,gateway.fcu.snapshot(self.path.rsplit('/',1)[-1]))
                    except FcuError as error:self.respond(error.status,{'detail':str(error)})
                elif self.path.startswith('/fcu/operations/'):
                    try:self.respond(200,gateway.fcu.operation(self.path.rsplit('/',1)[-1]))
                    except FcuError as error:self.respond(error.status,{'detail':str(error)})
                else:self.respond(404,{})

        def do_POST(self):
            if not self.authorized():
                return
            if self.path not in ('/commands','/missions/read','/fcu/read','/fcu/upload','/fcu/flight-action'):
                self.respond(404,{})
                return
            try:
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=(256*1024 if self.path=='/fcu/upload' else 4096):
                    raise ValueError('Invalid body size')
                request=json.loads(self.rfile.read(size))
                if self.path=='/commands':result=gateway.send_command(request)
                elif self.path=='/missions/read':result=gateway.read_mission(request)
                elif self.path=='/fcu/read':result=gateway.fcu.start_read(request)
                elif self.path=='/fcu/flight-action':result=gateway.fcu.start_flight_action(request)
                else:result=gateway.fcu.start_upload(request)
                self.respond(200,result)
            except (FcuError,MissionReadError) as error:
                self.respond(error.status,{'detail':str(error)})
            except (ValueError,KeyError,TypeError):
                detail = '无效的计划读取请求。' if self.path == '/missions/read' else 'Command rejected by adapter policy or parameters'
                self.respond(400, {'detail': detail})
    return Handler


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',required=True)
    args=parser.parse_args()
    with open(args.config,encoding='utf-8') as stream:
        config=json.load(stream)
    gateway=Gateway(config,os.environ.get('GROUND_STATION_TOKEN',''))
    thread=threading.Thread(target=gateway.receive,daemon=True)
    thread.start()
    server=ThreadingHTTPServer((config.get('httpBind','127.0.0.1'),config.get('httpPort',18089)),handler(gateway))
    server.daemon_threads=True
    try:
        print('MAVLink adapter HTTP listening; control enabled:',gateway.control_enabled(),flush=True)
        server.serve_forever()
    finally:
        gateway.stop.set()
        server.server_close()
        thread.join(2)


if __name__=='__main__':
    main()
