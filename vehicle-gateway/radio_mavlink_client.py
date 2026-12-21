"""Bridge the configured USB radio to the local MAVLink adapter, without CQUPT traffic."""
import argparse
import socket
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / 'radio-deps'))
import serial
from qgc_fanout import QgcFanout


def main(port):
    qgc=QgcFanout(14602,2,device_code='usv-01')
    while True:
        try:
            with serial.Serial(port, 115200, timeout=0.02, write_timeout=1) as radio:
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
                    if hasattr(socket,'SIO_UDP_CONNRESET'):udp.ioctl(socket.SIO_UDP_CONNRESET,False)
                    udp.bind(('127.0.0.1', 14552))
                    udp.setblocking(False)
                    print(f'USV radio connected: {port} -> 127.0.0.1:14555', flush=True)
                    last_report = time.monotonic()
                    rx = tx = 0
                    while True:
                        data = radio.read(max(1, min(radio.in_waiting, 4096)))
                        if data:
                            udp.sendto(data, ('127.0.0.1', 14555))
                            qgc.feed(data)
                            rx += len(data)
                        for _ in range(64):
                            try:
                                command, peer = udp.recvfrom(4096)
                            except BlockingIOError:
                                break
                            if command and peer in (('127.0.0.1', 14555), ('127.0.0.1', 14553)):
                                radio.write(command)
                                tx += len(command)
                        for packet in qgc.pending():
                            radio.write(packet)
                            tx+=len(packet)
                        now = time.monotonic()
                        if now - last_report >= 30:
                            print('USV radio bytes down=%d up=%d' % (rx, tx), flush=True)
                            rx = tx = 0
                            last_report = now
        except (OSError, serial.SerialException) as error:
            print('USV radio reconnecting: %s' % error, flush=True)
            time.sleep(2)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--serial-port', required=True)
    main(parser.parse_args().serial_port)
