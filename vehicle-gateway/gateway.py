"""MAVLink UDP adapter. No device traffic is sent unless a command is authorized.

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


class Gateway:
    def __init__(self, config, token, clock=time.monotonic):
        if len(token) < 32:
            raise ValueError('GROUND_STATION_TOKEN must contain at least 32 characters')
        self.config, self.token, self.clock = config, token, clock
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.commands = {}
        self.devices = {}
        self.parsers = {}
        self.sock = None
        self.last_error = None
        self.sender = mav.MAVLink(None, srcSystem=config.get('sourceSystem', 254),
                                  srcComponent=config.get('sourceComponent', 190))
        for item in config['devices']:
            key = (item['systemId'], item.get('componentId', 1))
            code = item['deviceCode']
            if key in self.devices or any(d['config']['deviceCode'] == code for d in self.devices.values()):
                raise ValueError('Duplicate device identity')
            if not (1 <= key[0] <= 255 and 1 <= key[1] <= 255) or key[0] == self.sender.srcSystem:
                raise ValueError('Invalid or conflicting MAVLink identity')
            if item['type'] not in ('UAV', 'USV'):
                raise ValueError('Unsupported vehicle type')
            socket.inet_aton(item['peerHost'])  # fixed IPv4 peer; never learn control targets from packets
            if not 1024 <= item['peerPort'] <= 65535:
                raise ValueError('Invalid peer port')
            self.devices[key] = {'config': item, 'heartbeat': None, 'seen': {}, 'values': {},
                                 'trajectory': deque(maxlen=500), 'lastTrack': 0}

    def ingest(self, message, now=None):
        now = self.clock() if now is None else now
        key = (message.get_srcSystem(), message.get_srcComponent())
        with self.lock:
            d = self.devices.get(key)
            if not d:
                return
            kind = message.get_type()
            v = d['values']
            if kind == 'HEARTBEAT':
                # Ignore GCS heartbeats and require an actual autopilot component.
                if message.autopilot == mav.MAV_AUTOPILOT_INVALID or message.type == mav.MAV_TYPE_GCS:
                    return
                d['heartbeat'] = now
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
                devices.append(dict(v, deviceCode=c['deviceCode'], type=c['type'], systemId=c['systemId'],
                                    componentId=c.get('componentId',1), online=online,
                                    heartbeatAgeMs=age('HEARTBEAT'), positionAgeMs=age('GLOBAL_POSITION_INT'),
                                    supportedCommands=c.get('commands',[]) if online and self.control_enabled() and self.control_compatible(d) else [],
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
                    'detail':self.last_error or '等待已配置设备的心跳与遥测'}

    @staticmethod
    def control_enabled():
        return os.environ.get('GROUND_STATION_CONTROL_ENABLED') == 'true'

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

    def receive(self):
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            sock.bind((self.config.get('udpBind','127.0.0.1'),self.config['udpPort']))
            sock.settimeout(.5)
            self.sock = sock
            try:
                while not self.stop.is_set():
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
                            d = self.devices.get((message.get_srcSystem(),message.get_srcComponent()))
                            if d and d['config']['peerHost'] == peer[0]:
                                self.ingest(message)
                    except socket.timeout:
                        pass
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
                self.respond(200,gateway.snapshot()) if self.path=='/status' else self.respond(404,{})

        def do_POST(self):
            if not self.authorized():
                return
            if self.path!='/commands':
                self.respond(404,{})
                return
            try:
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=4096:
                    raise ValueError('Invalid body size')
                request=json.loads(self.rfile.read(size))
                self.respond(200,gateway.send_command(request))
            except (ValueError,KeyError,TypeError):
                self.respond(400,{'detail':'Command rejected by adapter policy or parameters'})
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
