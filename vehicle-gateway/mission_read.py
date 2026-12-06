"""Bounded MAVLink 2 plan downloads. The only terminal packets are protocol ACKs."""

import math
import time

from pymavlink.dialects.v20 import ardupilotmega as mav


MISSION_TYPES = {
    'MISSION': mav.MAV_MISSION_TYPE_MISSION,
    'FENCE': mav.MAV_MISSION_TYPE_FENCE,
    'RALLY': mav.MAV_MISSION_TYPE_RALLY,
}
READ_RESPONSES = {'MISSION_COUNT', 'MISSION_ITEM_INT', 'MISSION_ITEM', 'MISSION_ACK'}
GLOBAL_FRAMES = {
    mav.MAV_FRAME_GLOBAL, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT, mav.MAV_FRAME_GLOBAL_TERRAIN_ALT,
    mav.MAV_FRAME_GLOBAL_INT, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, mav.MAV_FRAME_GLOBAL_TERRAIN_ALT_INT,
}
MAX_PLAN_ITEMS = 256
TRANSFER_TIMEOUT = 8.0
COUNT_TIMEOUT = 1.5
ITEM_TIMEOUT = 0.25
MAX_ATTEMPTS = 3


class MissionReadError(Exception):
    def __init__(self, status, detail, ack=None):
        super().__init__(detail)
        self.status = status
        self.ack = ack


def is_mavlink2(message):
    frame = message.get_msgbuf()
    return bool(frame and frame[0] == mav.PROTOCOL_MARKER_V2)


class MissionRead:
    """Transfer and matching state. All methods use the gateway's condition lock."""

    def __init__(self, condition, sender, identity, peer, mission_type):
        self.condition = condition
        self.sender = sender
        self.identity = identity
        self.peer = peer
        self.mission_type = mission_type
        self.kind = None
        self.seq = None
        self.reply = None

    def offer(self, message, peer):
        if self.kind is None or self.reply is not None or peer != self.peer:
            return
        if (message.get_srcSystem(), message.get_srcComponent()) != self.identity:
            return
        if (message.target_system, message.target_component) != (self.sender.srcSystem, self.sender.srcComponent):
            return
        if is_mavlink2(message) and message.mission_type != self.mission_type:
            return

        kind = message.get_type()
        if kind == 'MISSION_ACK':
            if message.type == mav.MAV_MISSION_ACCEPTED:
                return
        elif self.kind == 'MISSION_COUNT':
            if kind != self.kind:
                return
        elif kind not in ('MISSION_ITEM_INT', 'MISSION_ITEM') or message.seq != self.seq:
            return

        self.reply = message
        self.condition.notify_all()

    def _request(self, send, packet, kind, seq, timeout, deadline):
        self.kind, self.seq, self.reply = kind, seq, None
        try:
            for _ in range(MAX_ATTEMPTS):
                if time.monotonic() >= deadline:
                    break
                send(packet)
                attempt_deadline = min(deadline, time.monotonic() + timeout)
                while self.reply is None:
                    remaining = attempt_deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self.condition.wait(remaining)
                if self.reply is not None:
                    return self._check_reply(self.reply)
            raise MissionReadError(504, '等待设备返回计划数据超时。', mav.MAV_MISSION_OPERATION_CANCELLED)
        finally:
            self.kind, self.seq, self.reply = None, None, None

    @staticmethod
    def _check_reply(message):
        kind = message.get_type()
        if not is_mavlink2(message) or kind == 'MISSION_ITEM':
            raise MissionReadError(502, '设备未返回 MAVLink 2 MISSION_ITEM_INT 计划数据。', mav.MAV_MISSION_UNSUPPORTED)
        if kind == 'MISSION_ACK':
            raise MissionReadError(502, f'设备拒绝读取计划，MAV_MISSION_RESULT={message.type}。')
        return message

    def _item(self, message):
        is_nonpositional = self.mission_type == mav.MAV_MISSION_TYPE_MISSION and message.frame == mav.MAV_FRAME_MISSION
        if message.frame not in GLOBAL_FRAMES and not is_nonpositional:
            raise MissionReadError(502, f'设备返回了不支持的计划坐标帧 {message.frame}。', mav.MAV_MISSION_UNSUPPORTED_FRAME)
        item = {field: getattr(message, field) for field in ('seq', 'frame', 'command', 'current', 'autocontinue', 'x', 'y')}
        for field in ('z', 'param1', 'param2', 'param3', 'param4'):
            value = getattr(message, field)
            item[field] = value if math.isfinite(value) else None
        return item

    def _ack(self, send, result):
        send(self.sender.mission_ack_encode(*self.identity, result, self.mission_type))

    def download(self, send):
        # MAVLink Mission Protocol > Download a Plan from the Vehicle.
        deadline = time.monotonic() + TRANSFER_TIMEOUT
        try:
            count_packet = self.sender.mission_request_list_encode(*self.identity, self.mission_type)
            count = self._request(send, count_packet, 'MISSION_COUNT', None, COUNT_TIMEOUT, deadline).count
            if count > MAX_PLAN_ITEMS:
                raise MissionReadError(502, f'设备计划超过 {MAX_PLAN_ITEMS} 项读取上限。', mav.MAV_MISSION_NO_SPACE)
            items = []
            for seq in range(count):
                packet = self.sender.mission_request_int_encode(*self.identity, seq, self.mission_type)
                message = self._request(send, packet, 'MISSION_ITEM_INT', seq, ITEM_TIMEOUT, deadline)
                items.append(self._item(message))
            self._ack(send, mav.MAV_MISSION_ACCEPTED)
            return items
        except MissionReadError as error:
            if error.ack is not None:
                try:
                    self._ack(send, error.ack)
                except MissionReadError:
                    pass  # Keep the original error if the peer stopped being reachable.
            raise
