"""Nearby test: fan out one VRS stream over the USV radio; UAV uses its semantic bridge."""
import datetime
import json
import math
import os
from pathlib import Path
import socket
import sys
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / '.deps'))
from pymavlink.dialects.v20 import ardupilotmega as mav
from rtcm_protocol import RtcmParser

def status():
    request = urllib.request.Request('http://127.0.0.1:18089/status', headers={'X-Adapter-Token': os.environ['GROUND_STATION_TOKEN']})
    with urllib.request.urlopen(request, timeout=2) as response:
        return {d['deviceCode']:d for d in json.load(response)['devices']}

def valid(d):
    return d and d.get('online') and d.get('positionValid') and (d.get('positionAgeMs') or 0)<3000 and (d.get('gpsFix') or 0)>=3

def gga(d):
    def coord(v, width):
        v=abs(v); degree=int(v)
        return f'{degree:0{width}d}{(v-degree)*60:09.6f}'
    lat,lon=d['latitude'],d['longitude']
    quality={3:1,4:2,5:5,6:4}.get(d['gpsFix'],1)
    utc=datetime.datetime.now(datetime.timezone.utc).strftime('%H%M%S.00')
    body=f'GNGGA,{utc},{coord(lat,2)},{"N" if lat>=0 else "S"},{coord(lon,3)},{"E" if lon>=0 else "W"},{quality},{min(d.get("satellites") or 0,99):02d},1.0,{d.get("altitudeMslM") or 0:.3f},M,0.0,M,,'
    checksum=0
    for c in body:checksum^=ord(c)
    return f'${body}*{checksum:02X}\r\n'.encode()

def update_gga():
    while True:
        try:
            d=status().get('uav-01')
            if valid(d):
                with socket.create_connection(('127.0.0.1',18087),timeout=2) as sock:sock.sendall(gga(d))
        except Exception as error:print('GGA retry',type(error).__name__,flush=True)
        time.sleep(5)

def main():
    threading.Thread(target=update_gga,daemon=True).start()
    sender=mav.MAVLink(None,srcSystem=254,srcComponent=190)
    sequence=0
    with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as udp:
        udp.bind(('127.0.0.1',14553))
        while True:
            try:
                parser=RtcmParser(); frames=skipped=0;last=0
                with socket.create_connection(('127.0.0.1',18086),timeout=5) as stream:
                    stream.settimeout(15)
                    while True:
                        block=stream.recv(8192)
                        if not block:raise ConnectionError('RTCM source closed')
                        devices=status();a=devices.get('uav-01');b=devices.get('usv-01')
                        nearby=valid(a) and valid(b) and math.hypot((a['latitude']-b['latitude'])*111320,(a['longitude']-b['longitude'])*111320*math.cos(math.radians(a['latitude'])))<100
                        for frame in parser.feed(block):
                            if not nearby or len(frame)>720:skipped+=1;continue
                            fragments=[frame[i:i+180] for i in range(0,len(frame),180)]
                            if len(fragments)>1 and len(fragments[-1])==180 and len(fragments)<4:fragments.append(b'')
                            for i,part in enumerate(fragments):
                                flags=0 if len(fragments)==1 else 1|(i<<1)|(sequence<<3)
                                packet=sender.gps_rtcm_data_encode(flags,len(part),list(part.ljust(180,b'\0'))).pack(sender)
                                sender.seq=(sender.seq+1)%256
                                udp.sendto(packet,('127.0.0.1',14552))
                            sequence=(sequence+1)%32;frames+=1
                        if time.monotonic()-last>10:
                            print('USV RTCM frames=%d skipped=%d nearby=%s'%(frames,skipped,nearby),flush=True);last=time.monotonic()
            except Exception as error:
                print('RTCM retry',type(error).__name__,flush=True);time.sleep(2)

if __name__=='__main__':main()
