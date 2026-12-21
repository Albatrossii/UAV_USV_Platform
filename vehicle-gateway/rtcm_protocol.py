"""Pure RTCM3 validation; no hardware or network side effects."""


def crc24q(data):
    crc = 0
    for b in data:
        crc ^= b << 16
        for _ in range(8):
            crc <<= 1
            if crc & 0x1000000:
                crc ^= 0x1864CFB
    return crc & 0xffffff


class RtcmParser:
    def __init__(self):
        self.buffer = bytearray()
        self.bad_crc = 0

    def feed(self, data):
        self.buffer.extend(data)
        frames = []
        while self.buffer:
            if self.buffer[0] != 0xd3:
                del self.buffer[0]
                continue
            if len(self.buffer) < 3:
                break
            if self.buffer[1] & 0xfc:
                del self.buffer[0]
                continue
            size = ((self.buffer[1] & 3) << 8 | self.buffer[2]) + 6
            if len(self.buffer) < size:
                break
            candidate = bytes(self.buffer[:size])
            if crc24q(candidate[:-3]) != int.from_bytes(candidate[-3:], 'big'):
                self.bad_crc += 1
                del self.buffer[0]
                continue
            del self.buffer[:size]
            frames.append(candidate)
        return frames
