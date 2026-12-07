import json
import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from unittest.mock import patch

from gateway import Gateway, handler, mav
from mission_read import MAX_PLAN_ITEMS, MissionReadError


class SyntheticSocket:
    def __init__(self):
        self.packets = []
        self.reply = lambda message: None
        self.parser = mav.MAVLink(None)

    def sendto(self, data, peer):
        message = self.parser.parse_buffer(data)[0]
        self.packets.append((message, peer))
        self.reply(message)


class MissionReadTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.peer = ('127.0.0.1', 14551)
        self.device = {
            'deviceCode': 'uav-01', 'systemId': 1, 'componentId': 1, 'type': 'UAV',
            'peerHost': self.peer[0], 'peerPort': self.peer[1], 'missionReadEnabled': True,
        }
        self.gateway = Gateway({'udpPort': 14555, 'devices': [self.device]}, 'x' * 32, lambda: self.now)
        self.socket = SyntheticSocket()
        self.gateway.sock = self.socket
        self.sender = mav.MAVLink(None, srcSystem=1, srcComponent=1)
        self.parser = mav.MAVLink(None)
        environment = patch.dict(os.environ, {'GROUND_STATION_MISSION_READ_ENABLED': 'true'})
        environment.start()
        self.addCleanup(environment.stop)

    def deliver(self, message, peer=None, *, mavlink1=False):
        packet = message.pack(self.sender, force_mavlink1=mavlink1)
        for reply in self.parser.parse_buffer(packet):
            self.gateway.ingest(reply, peer=self.peer if peer is None else peer)

    def heartbeat(self, peer=None, *, mavlink1=False):
        self.deliver(self.sender.heartbeat_encode(
            mav.MAV_TYPE_QUADROTOR, mav.MAV_AUTOPILOT_ARDUPILOTMEGA, 0, 0, mav.MAV_STATE_STANDBY,
        ), peer, mavlink1=mavlink1)

    def read(self, kind='MISSION'):
        return self.gateway.read_mission({'deviceCode': 'uav-01', 'type': kind})

    def assert_read_error(self, status, kind='MISSION'):
        with self.assertRaises(MissionReadError) as error:
            self.read(kind)
        self.assertEqual(status, error.exception.status)
        return str(error.exception)

    def messages(self):
        return [message for message, _ in self.socket.packets]

    def test_requires_explicit_enablement_and_exact_fresh_mavlink2_endpoint(self):
        self.heartbeat(('127.0.0.1', 14552))
        self.assertFalse(self.gateway.snapshot()['devices'][0]['missionReadEnabled'])
        self.assert_read_error(409)
        self.heartbeat(mavlink1=True)
        self.assertFalse(self.gateway.snapshot()['devices'][0]['missionReadEnabled'])
        self.assert_read_error(409)
        self.heartbeat()
        self.assertTrue(self.gateway.snapshot()['devices'][0]['missionReadEnabled'])
        with patch.dict(os.environ, {'GROUND_STATION_MISSION_READ_ENABLED': 'false'}):
            self.assert_read_error(403)
        self.device['missionReadEnabled'] = 'true'
        self.assert_read_error(403)
        self.device['missionReadEnabled'] = True
        self.now += 6
        self.heartbeat(('127.0.0.1', 14552))
        self.assertTrue(self.gateway.snapshot()['devices'][0]['online'])
        self.assertFalse(self.gateway.snapshot()['devices'][0]['missionReadEnabled'])
        self.assert_read_error(409)
        self.assertEqual([], self.messages())

    def test_ignores_mismatched_replies_and_preserves_raw_item_data(self):
        self.heartbeat()

        def reply(request):
            kind = request.get_type()
            if kind == 'MISSION_REQUEST_LIST':
                self.deliver(self.sender.mission_count_encode(254, 190, 9, request.mission_type), ('127.0.0.1', 14552))
                self.deliver(self.sender.mission_count_encode(254, 191, 9, request.mission_type))
                self.deliver(self.sender.mission_count_encode(254, 190, 9, mav.MAV_MISSION_TYPE_FENCE))
                self.sender.srcComponent = 2
                self.deliver(self.sender.mission_count_encode(254, 190, 9, request.mission_type))
                self.sender.srcComponent = 1
                self.deliver(self.sender.mission_count_encode(254, 190, 1, request.mission_type))
            elif kind == 'MISSION_REQUEST_INT':
                for seq in (request.seq + 1, request.seq):
                    self.deliver(self.sender.mission_item_int_encode(
                        254, 190, seq, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, mav.MAV_CMD_NAV_WAYPOINT,
                        1, 1, 0.5, float('nan'), float('inf'), -2, 228561230, 1136712340, 27.5, request.mission_type,
                    ))

        self.socket.reply = reply
        result = self.read()
        self.assertEqual({'deviceCode': 'uav-01', 'type': 'MISSION', 'items': [{
            'seq': 0, 'frame': mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, 'command': mav.MAV_CMD_NAV_WAYPOINT,
            'current': 1, 'autocontinue': 1, 'x': 228561230, 'y': 1136712340, 'z': 27.5,
            'param1': 0.5, 'param2': None, 'param3': None, 'param4': -2.0,
        }]}, result)
        json.dumps(result, allow_nan=False)
        self.assertEqual(['MISSION_REQUEST_LIST', 'MISSION_REQUEST_INT', 'MISSION_ACK'], [m.get_type() for m in self.messages()])
        self.assertEqual(mav.MAV_MISSION_ACCEPTED, self.messages()[-1].type)
        self.assertTrue(all(peer == self.peer for _, peer in self.socket.packets))
        self.assertEqual({}, self.gateway.commands)
        self.assert_read_error(409)  # delayed responses cannot immediately enter a new read

    def test_empty_plan_completes_and_oversized_plan_rejects_without_item_requests(self):
        self.heartbeat()

        def reply(request):
            if request.get_type() == 'MISSION_REQUEST_LIST':
                count = 0 if request.mission_type == mav.MAV_MISSION_TYPE_FENCE else MAX_PLAN_ITEMS + 1
                self.deliver(self.sender.mission_count_encode(254, 190, count, request.mission_type))

        self.socket.reply = reply
        self.assertEqual([], self.read('FENCE')['items'])
        self.assertEqual(mav.MAV_MISSION_TYPE_FENCE, self.messages()[-1].mission_type)
        self.assertEqual(mav.MAV_MISSION_ACCEPTED, self.messages()[-1].type)
        self.assert_read_error(502, 'RALLY')
        self.assertEqual(mav.MAV_MISSION_NO_SPACE, self.messages()[-1].type)
        self.assertNotIn('MISSION_REQUEST_INT', [message.get_type() for message in self.messages()])

    def test_rejects_an_unsupported_item_frame_without_returning_partial_data(self):
        self.heartbeat()

        def reply(request):
            if request.get_type() == 'MISSION_REQUEST_LIST':
                self.deliver(self.sender.mission_count_encode(254, 190, 1, request.mission_type))
            elif request.get_type() == 'MISSION_REQUEST_INT':
                self.deliver(self.sender.mission_item_int_encode(
                    254, 190, request.seq, mav.MAV_FRAME_LOCAL_NED, mav.MAV_CMD_NAV_WAYPOINT,
                    1, 1, 0, 0, 0, 0, 100, 200, 20, request.mission_type,
                ))

        self.socket.reply = reply
        self.assertIn('坐标帧', self.assert_read_error(502))
        self.assertEqual(mav.MAV_MISSION_UNSUPPORTED_FRAME, self.messages()[-1].type)

    def test_rejects_a_legacy_float_item(self):
        self.heartbeat()

        def reply(request):
            if request.get_type() == 'MISSION_REQUEST_LIST':
                self.deliver(self.sender.mission_count_encode(254, 190, 1, request.mission_type))
            elif request.get_type() == 'MISSION_REQUEST_INT':
                self.deliver(self.sender.mission_item_encode(
                    254, 190, request.seq, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT, mav.MAV_CMD_NAV_WAYPOINT,
                    1, 1, 0, 0, 0, 0, 22.85, 113.67, 20, request.mission_type,
                ))

        self.socket.reply = reply
        self.assertIn('MISSION_ITEM_INT', self.assert_read_error(502))
        self.assertEqual(mav.MAV_MISSION_UNSUPPORTED, self.messages()[-1].type)

    def test_timeout_is_bounded_and_concurrent_operation_must_wait(self):
        self.heartbeat()
        sent = threading.Event()
        self.socket.reply = lambda message: sent.set()
        with patch('mission_read.COUNT_TIMEOUT', 0.15), patch('mission_read.TRANSFER_TIMEOUT', 0.30):
            with ThreadPoolExecutor() as workers:
                future = workers.submit(self.read)
                self.assertTrue(sent.wait(0.5))
                self.assert_read_error(409, 'FENCE')
                with self.assertRaises(MissionReadError) as error:
                    future.result(timeout=1)
        self.assertEqual(504, error.exception.status)
        self.assertEqual(mav.MAV_MISSION_OPERATION_CANCELLED, self.messages()[-1].type)
        self.assertIsNone(self.gateway.active_mission_read)

    def test_adapter_post_checks_the_shared_token_before_reading(self):
        self.heartbeat()
        request = object.__new__(handler(self.gateway))
        data = json.dumps({'deviceCode': 'uav-01', 'type': 'MISSION'}).encode()
        request.path = '/missions/read'
        request.rfile = BytesIO(data)
        request.headers = {'Content-Length': str(len(data)), 'X-Adapter-Token': 'denied'}
        with patch.object(request, 'respond') as respond:
            request.do_POST()
        respond.assert_called_once_with(401, {'detail': 'Unauthorized'})
        self.assertEqual([], self.messages())


if __name__ == '__main__':
    unittest.main()
