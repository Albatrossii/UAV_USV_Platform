"""Copy MAVLink to HyperQGC; map USV identity only on its dedicated copy."""
import socket
import sys
import time
import json
from collections import Counter
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent / '.deps'))
from pymavlink.dialects.v20 import ardupilotmega as mav

READ_MESSAGES = {'HEARTBEAT','PING','TIMESYNC','PARAM_REQUEST_LIST','PARAM_REQUEST_READ',
                 'PARAM_EXT_REQUEST_LIST','PARAM_EXT_REQUEST_READ','REQUEST_DATA_STREAM',
                 'MISSION_REQUEST_LIST','MISSION_REQUEST','MISSION_REQUEST_INT','MISSION_ACK'}
READ_COMMANDS = {511,512,520}

def permitted(message):
    kind=message.get_type()
    if kind=='COMMAND_LONG':
        return message.command in READ_COMMANDS
    return kind in READ_MESSAGES

class QgcFanout:
    def __init__(self, port, public_system, qgc_port=14550, device_code=None):
        self.public_system=public_system
        self.qgc_port=qgc_port
        self.device_code=device_code
        self._busy=False;self._busy_checked=0
        self.sock=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
        # The optional desktop GCS may be closed. Its ICMP port-unreachable
        # replies must never restart either hardware telemetry transport.
        if hasattr(socket, 'SIO_UDP_CONNRESET'):
            try:self.sock.ioctl(socket.SIO_UDP_CONNRESET, False)
            except OSError:pass
        self.sock.bind(('127.0.0.1',port));self.sock.setblocking(False)
        self.down=mav.MAVLink(None);self.down.robust_parsing=True
        self.up=mav.MAVLink(None);self.up.robust_parsing=True
        self.sender=mav.MAVLink(None)
        self.copied=0;self.requests=0;self.blocked=0
        self.types=Counter();self.up_types=Counter();self.last_report=0

    def feed(self,data):
        try:messages=self.down.parse_buffer(data) or []
        except mav.MAVError:return
        for message in messages:
            if message.get_type()=='BAD_DATA' or message.get_srcSystem()!=1:continue
            if message.get_signed():continue  # Never rewrite signed traffic.
            self.sender.srcSystem=self.public_system
            self.sender.srcComponent=message.get_srcComponent()
            self.sender.seq=message.get_seq()
            try:self.sock.sendto(message.pack(self.sender),('127.0.0.1',self.qgc_port))
            except OSError:continue  # Optional copy; the web adapter already received the original.
            self.copied+=1
            self.types[message.get_type()]+=1
        if time.monotonic()-self.last_report>10:
            print('HyperQGC sys=%d copied=%d requests=%d blocked=%d params=%d upstream=%s' % (self.public_system,self.copied,self.requests,self.blocked,self.types['PARAM_VALUE'],dict(self.up_types)),flush=True)
            self.last_report=time.monotonic()

    def web_transaction_busy(self):
        if not self.device_code:return False
        now=time.monotonic()
        if now-self._busy_checked>1:
            self._busy_checked=now
            try:
                path=Path(__file__).resolve().parent.parent/'.local-tools'/'fcu'/'operations.json'
                jobs=json.loads(path.read_text(encoding='utf8'))
                self._busy=any(j.get('deviceCode')==self.device_code and j.get('status')=='RUNNING' for j in jobs.values())
            except (OSError,ValueError):pass
        return self._busy

    def pending(self):
        packets=[]
        for _ in range(64):
            try:data,peer=self.sock.recvfrom(65535)
            except BlockingIOError:break
            except ConnectionResetError:continue
            if peer!=('127.0.0.1',self.qgc_port):
                print('HyperQGC ignored peer',peer,flush=True);continue
            try:messages=self.up.parse_buffer(data) or []
            except mav.MAVError:continue
            for message in messages:
                self.up_types[message.get_type()]+=1
                if message.get_type()=='BAD_DATA' or message.get_signed():continue
                target=getattr(message,'target_system',0)
                if message.get_type()=='PARAM_REQUEST_READ' and self.up_types['PARAM_REQUEST_READ']<=8:
                    print('HyperQGC parameter read',self.public_system,target,message.param_id,message.param_index,flush=True)
                if target not in (0,self.public_system):continue
                if not permitted(message):self.blocked+=1;continue
                # Continue copying all telemetry to the desktop GCS. Serialize
                # its parameter/mission requests behind the web transaction.
                if self.web_transaction_busy() and message.get_type() not in ('HEARTBEAT','PING','TIMESYNC'):
                    self.blocked+=1;continue
                if hasattr(message,'target_system'):message.target_system=1
                if message.get_type()=='REQUEST_DATA_STREAM':message.req_message_rate=min(message.req_message_rate,5)
                if message.get_type()=='COMMAND_LONG' and message.command==511 and message.param2>0:
                    message.param2=max(message.param2,200000)
                self.sender.srcSystem=message.get_srcSystem()
                self.sender.srcComponent=message.get_srcComponent()
                self.sender.seq=message.get_seq()
                packets.append(message.pack(self.sender));self.requests+=1
        return packets

    def close(self):self.sock.close()
