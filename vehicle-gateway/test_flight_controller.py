"""In-memory MAVLink peer. No UDP socket or device is used by these tests."""
import os
import tempfile
import unittest
from unittest.mock import patch

from flight_controller import FcuError
from gateway import Gateway, mav
from test_mission_read import SyntheticSocket


class FlightControllerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        flags = patch.dict(os.environ, GROUND_STATION_MISSION_READ_ENABLED='true', GROUND_STATION_CONTROL_ENABLED='true')
        flags.start()
        self.addCleanup(flags.stop)
        device = dict(deviceCode='uav-01', type='UAV', systemId=1, componentId=1,
                      missionReadEnabled=True, missionUploadEnabled=True,
                      peerHost='127.0.0.1', peerPort=14551)
        config = dict(udpPort=14560, fcuStateDir=directory.name,
                      devices=[device, dict(device, deviceCode='uav-02', peerPort=14552)])
        self.gateway = Gateway(config, 'test' * 8, lambda: 100.0)
        self.fcu = self.gateway.fcu
        self.sock = self.gateway.sock = SyntheticSocket()
        self.sender = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        self.parser = mav.MAVLink(None)
        self.code = device['deviceCode']
        self.rows = []
        self.corrupt = False
        self.deliver(self.sender.heartbeat_encode(mav.MAV_TYPE_QUADROTOR, mav.MAV_AUTOPILOT_ARDUPILOTMEGA,
                                                  0, 0, mav.MAV_STATE_STANDBY))
        self.fcu.cache[self.code]['home'] = dict(latitude=29.53, longitude=106.6, altitudeMslM=100)
        self.sock.reply = self.respond

    def deliver(self, packet):
        for message in self.parser.parse_buffer(packet.pack(self.sender)):
            self.gateway.ingest(message, peer=('127.0.0.1', 14551))

    def respond(self, msg):
        kind = msg.get_type()
        if kind == 'MISSION_REQUEST_LIST':
            self.deliver(self.sender.mission_count_encode(254, 190, len(self.rows)))
        elif kind == 'MISSION_COUNT':
            self.expected = msg.count
            self.deliver(self.sender.mission_request_int_encode(254, 190, 0))
        elif kind == 'MISSION_ITEM_INT':
            self.rows.append(msg)
            if self.expected == len(self.rows):
                self.deliver(self.sender.mission_ack_encode(254, 190, mav.MAV_MISSION_ACCEPTED))
            else:
                self.deliver(self.sender.mission_request_int_encode(254, 190, len(self.rows)))
        elif kind == 'MISSION_REQUEST_INT':
            item = self.rows[msg.seq]
            z = item.z + int(self.corrupt and msg.seq == 2)
            self.deliver(self.sender.mission_item_int_encode(
                254, 190, msg.seq, item.frame, item.command, 0, 1,
                item.param1, item.param2, item.param3, item.param4, item.x, item.y, z))

    def upload(self):
        point = dict(command=22, frame=3, x=295300000, y=1066000000, z=15,
                     param1=0, param2=0, param3=0, param4=None)
        items = self.fcu.validate_items([point, dict(point, command=16, x=295300100)])
        self.fcu.jobs['test-id'] = {'deviceCode': self.code}
        with patch('flight_controller.time.sleep'):
            return self.fcu._upload('test-id', self.code, items, False)

    def test_separates_same_system_ids_and_checks_both_switches(self):
        self.assertTrue(self.fcu.snapshot(self.code)['missionUploadEnabled'])
        self.assertFalse(self.fcu.snapshot('uav-02')['missionUploadEnabled'])
        os.environ['GROUND_STATION_CONTROL_ENABLED'] = 'false'
        with self.assertRaises(FcuError):
            self.upload()
        self.assertFalse(self.sock.packets)

    def test_uses_only_selected_peer_and_verifies_without_arming(self):
        self.assertTrue(self.upload()['verified'])
        self.assertEqual(len(self.rows), 3)
        for packet, peer in self.sock.packets:
            self.assertEqual(peer, ('127.0.0.1', 14551))
            self.assertTrue(packet.get_type().startswith('MISSION_'))

    def test_bad_readback_fails_before_any_arm_action(self):
        self.corrupt = True
        with self.assertRaisesRegex(FcuError, '不一致'):
            self.upload()
        self.assertFalse(self.fcu.jobs['test-id'].get('verified'))
        self.assertNotIn('COMMAND_LONG', [packet.get_type() for packet, _ in self.sock.packets])
