import copy
import importlib.util
import os
from pathlib import Path
import socket
import threading
import time
import unittest
from unittest.mock import patch
import uuid

from gateway import Gateway, mav


class GatewayTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.config = {'udpBind':'127.0.0.1','udpPort':0,'devices':[
            {'deviceCode':'uav-01','systemId':1,'componentId':1,'type':'UAV',
             'peerHost':'127.0.0.1','peerPort':14551,'commands':['UAV_RETURN','UAV_TAKEOFF']}]}
        self.g = Gateway(self.config,'x'*32,lambda:self.now)
        self.sender = mav.MAVLink(None,srcSystem=1,srcComponent=1)
        self.parser = mav.MAVLink(None)

    def receive(self, message):
        message=self.parser.parse_buffer(message.pack(self.sender))[0]
        self.g.ingest(message)

    def heartbeat(self, armed=False):
        self.receive(self.sender.heartbeat_encode(mav.MAV_TYPE_QUADROTOR,mav.MAV_AUTOPILOT_ARDUPILOTMEGA,
            mav.MAV_MODE_FLAG_SAFETY_ARMED if armed else 0,4,mav.MAV_STATE_ACTIVE))

    def request(self,command='UAV_RETURN'):
        return {'commandId':str(uuid.uuid4()),'deviceCode':'uav-01','command':command}

    def test_unmapped_and_gcs_heartbeats_cannot_create_vehicle(self):
        self.sender.srcSystem=99
        self.heartbeat()
        self.assertFalse(self.g.snapshot()['devices'][0]['online'])
        self.sender.srcSystem=1
        self.receive(self.sender.heartbeat_encode(mav.MAV_TYPE_GCS,mav.MAV_AUTOPILOT_INVALID,0,0,0))
        self.assertFalse(self.g.snapshot()['devices'][0]['online'])

    def test_position_scaling_and_freshness_is_independent_of_heartbeat(self):
        self.heartbeat()
        self.receive(self.sender.global_position_int_encode(0,228561230,1136712340,52300,35200,300,400,0,12800))
        d=self.g.snapshot()['devices'][0]
        self.assertEqual(35.2,d['relativeAltitudeM'])
        self.assertAlmostEqual(113.671234,d['longitude'])
        self.assertEqual(5,d['speedMps'])
        self.now+=6
        self.heartbeat()
        d=self.g.snapshot()['devices'][0]
        self.assertTrue(d['online'])
        self.assertIsNone(d['latitude'])
        self.assertFalse(d['positionValid'])

    def test_controls_default_off_and_never_auto_arm(self):
        self.heartbeat()
        with patch.dict(os.environ,{'GROUND_STATION_CONTROL_ENABLED':'false'}):
            with self.assertRaises(ValueError):self.g.send_command(self.request())
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            self.g.sock=sock
            with patch.dict(os.environ,{'GROUND_STATION_CONTROL_ENABLED':'true'}):
                r=self.request('UAV_TAKEOFF');r['altitudeM']=20
                with self.assertRaises(ValueError):self.g.send_command(r)

    def test_other_firmware_cannot_inherit_ardupilot_command_semantics(self):
        self.receive(self.sender.heartbeat_encode(mav.MAV_TYPE_QUADROTOR,mav.MAV_AUTOPILOT_PX4,0,4,mav.MAV_STATE_ACTIVE))
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            self.g.sock=sock
            with patch.dict(os.environ,{'GROUND_STATION_CONTROL_ENABLED':'true'}):
                self.assertTrue(self.g.snapshot()['devices'][0]['online'])
                self.assertEqual([],self.g.snapshot()['devices'][0]['supportedCommands'])
                with self.assertRaises(ValueError):self.g.send_command(self.request())

    def test_udp_roundtrip_identity_dedupe_and_ack_does_not_mark_motion_complete(self):
        self.heartbeat()
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as peer,socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            peer.bind(('127.0.0.1',0));peer.settimeout(.3)
            self.config['devices'][0]['peerPort']=peer.getsockname()[1]
            self.g.sock=sock
            with patch.dict(os.environ,{'GROUND_STATION_CONTROL_ENABLED':'true'}):
                r=self.request();result=self.g.send_command(r)
                packet=peer.recv(2048);decoded=mav.MAVLink(None).parse_buffer(packet)[0]
                self.assertEqual(20,decoded.command)
                self.assertEqual(1,decoded.target_system)
                self.assertEqual(254,decoded.get_srcSystem())
                self.assertEqual('SENT',result['status'])
                self.g.send_command(r)
                with self.assertRaises(socket.timeout):peer.recv(2048)
                altered=copy.deepcopy(r);altered['command']='UAV_TAKEOFF'
                with self.assertRaises(ValueError):self.g.send_command(altered)
                self.receive(self.sender.command_ack_encode(20,mav.MAV_RESULT_ACCEPTED))
                self.assertEqual('ACK_ACCEPTED',self.g.snapshot()['commands'][0]['status'])

    def test_timeout_is_unknown_and_blocks_resubmission(self):
        self.heartbeat()
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
            self.g.sock=sock
            with patch.dict(os.environ,{'GROUND_STATION_CONTROL_ENABLED':'true'}):
                self.g.send_command(self.request())
                self.now+=31;self.heartbeat()
                self.assertEqual('UNKNOWN',self.g.snapshot()['commands'][0]['status'])
                with self.assertRaises(ValueError):self.g.send_command(self.request())

    def test_real_udp_parser_rejects_bad_crc_then_accepts_configured_heartbeat(self):
        thread=threading.Thread(target=self.g.receive,daemon=True);thread.start()
        try:
            deadline=time.monotonic()+2
            while self.g.sock is None and time.monotonic()<deadline:time.sleep(.01)
            port=self.g.sock.getsockname()[1]
            message=self.sender.heartbeat_encode(mav.MAV_TYPE_QUADROTOR,mav.MAV_AUTOPILOT_ARDUPILOTMEGA,0,4,mav.MAV_STATE_ACTIVE)
            packet=message.pack(self.sender)
            with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as client:
                client.sendto(packet[:-1]+bytes([packet[-1]^0xff]),('127.0.0.1',port))
                time.sleep(.05)
                self.assertFalse(self.g.snapshot()['devices'][0]['online'])
                client.sendto(packet,('127.0.0.1',port))
                deadline=time.monotonic()+2
                while not self.g.snapshot()['devices'][0]['online'] and time.monotonic()<deadline:time.sleep(.01)
                self.assertTrue(self.g.snapshot()['devices'][0]['online'])
        finally:
            self.g.stop.set();thread.join(2)


if __name__=='__main__':unittest.main()
