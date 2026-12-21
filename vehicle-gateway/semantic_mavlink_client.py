"""Shared semantic MAVLink transport; the device-side policy validates uplink."""
import argparse
import socket
import select
import time
from qgc_fanout import QgcFanout


def main():
    qgc=QgcFanout(14601,1,device_code='uav-01')
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        if hasattr(socket,'SIO_UDP_CONNRESET'):udp.ioctl(socket.SIO_UDP_CONNRESET,False)
        udp.bind(('127.0.0.1', 14551))
        while True:
            try:
                with socket.create_connection((args.receiver, args.receiver_port), timeout=5,
                                              source_address=(args.source, 0)) as stream:
                    stream.settimeout(2)
                    last_received=time.monotonic()
                    print(f'Semantic MAVLink connected: {args.source} -> {args.receiver}', flush=True)
                    while True:
                        # A relay can keep its TCP connection open after the
                        # onboard source reboots. Outgoing heartbeats alone
                        # must not keep that dead telemetry session alive.
                        if time.monotonic()-last_received>8:
                            raise ConnectionError('No FCU telemetry for 8s; reopening semantic relay')
                        ready,_,_=select.select([stream, udp],[],[],.02)
                        if stream in ready:
                            data = stream.recv(65507)
                            if not data:
                                raise ConnectionError('Semantic source disconnected')
                            last_received=time.monotonic()
                            udp.sendto(data, ('127.0.0.1', 14555))
                            qgc.feed(data)
                        if udp in ready:
                            request, peer = udp.recvfrom(65507)
                            if peer == ('127.0.0.1', 14555):
                                stream.sendall(request)
                        for packet in qgc.pending():stream.sendall(packet)
            except OSError as error:
                print('Semantic MAVLink reconnecting: ' + str(error), flush=True)
                time.sleep(2)


def receive_only(peer_port, target_port):
    """Forward only received MAVLink bytes to the selected local device."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        if hasattr(socket, 'SIO_UDP_CONNRESET'):
            udp.ioctl(socket.SIO_UDP_CONNRESET, False)
        udp.bind(('127.0.0.1', peer_port))
        print(f'Read-only semantic receiver listening on UDP {peer_port}', flush=True)
        while True:
            try:
                with socket.create_connection((args.receiver, args.receiver_port), timeout=5,
                                              source_address=(args.source, 0)) as stream:
                    stream.settimeout(10)
                    print('Read-only semantic connection ready; waiting for telemetry', flush=True)
                    received = False
                    while True:
                        data = stream.recv(16384)
                        if not data:
                            raise ConnectionError('Semantic source disconnected')
                        udp.sendto(data, ('127.0.0.1', target_port))
                        if not received:
                            print('Received semantic MAVLink telemetry', flush=True)
                            received = True
            except OSError as error:
                print('Read-only semantic link reconnecting: ' + str(error), flush=True)
                time.sleep(2)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--read-only-peer-port', type=int)
    parser.add_argument('--read-only-target-port', type=int)
    parser.add_argument('--receiver', required=True, help='Semantic MAVLink bridge address')
    parser.add_argument('--receiver-port', type=int, default=18782)
    parser.add_argument('--source', required=True, help='Local radio interface address')
    args = parser.parse_args()
    ports = (args.read_only_peer_port, args.read_only_target_port)
    if ports == (None, None):
        main()
    elif all(port is not None and 1024 <= port <= 65535 for port in ports) and ports[0] != ports[1]:
        receive_only(*ports)
    else:
        parser.error('Read-only mode requires two distinct UDP ports between 1024 and 65535')
