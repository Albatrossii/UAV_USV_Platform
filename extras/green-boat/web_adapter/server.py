"""Local JPEG inference adapter for the semantic camera uplink."""
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import threading
import time
import sys
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[3] / '.local-tools' / 'green-boat'
CACHE = ROOT / '.cache'
CACHE.mkdir(parents=True, exist_ok=True)
(CACHE / 'Ultralytics').mkdir(exist_ok=True)
os.environ.setdefault('YOLO_CONFIG_DIR', str(CACHE))
os.environ.setdefault('YOLO_OFFLINE', 'true')
os.environ.setdefault('YOLO_AUTOINSTALL', 'false')
MODEL_PATH = Path(os.getenv('GREEN_BOAT_MODEL', str(ROOT / 'green_boat_v3.pt')))
MODEL_ID = 'green_boat_v3'
model = None
model_sha = ''
token = ''
inference_lock = threading.Lock()


def recognize(jpeg):
    import cv2
    import numpy as np
    image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
    if image is None or image.size > 48_000_000:
        raise ValueError('Invalid image')
    started = time.monotonic()
    result = model.predict(image, device='cpu', imgsz=640, conf=0.5,
                           classes=[0], max_det=10, verbose=False, save=False)[0]
    detections = [{'classId': int(b.cls[0]), 'className': 'green_boat_hull',
                   'confidence': float(b.conf[0]),
                   'bbox': [float(v) for v in b.xyxy[0]]} for b in result.boxes.cpu()]
    height, width = image.shape[:2]
    ok, encoded = cv2.imencode('.jpg', result.plot(), [cv2.IMWRITE_JPEG_QUALITY, 80])
    if not ok:
        raise ValueError('Cannot encode image')
    return {'model': MODEL_ID, 'modelSha256': model_sha, 'width': width, 'height': height,
            'detections': detections, 'inferenceMs': round((time.monotonic()-started)*1000),
            'imageBase64': base64.b64encode(encoded).decode('ascii')}


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body):
        data = json.dumps(body, allow_nan=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path != '/health/ready':
            self.reply(404, {'error': 'NOT_FOUND'})
            return
        self.reply(200, {'ready': model is not None, 'model': MODEL_ID,
                         'modelSha256': model_sha, 'device': 'cpu'})

    def do_POST(self):
        if self.path != '/infer':
            self.reply(404, {'error': 'NOT_FOUND'})
            return
        if not hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + token):
            self.reply(401, {'error': 'UNAUTHORIZED'})
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= 3*1024*1024 or self.headers.get('Content-Type') != 'image/jpeg':
                self.reply(400, {'error': 'INVALID_IMAGE'})
                return
            if not inference_lock.acquire(blocking=False):
                self.reply(429, {'error': 'BUSY'})
                return
            try:
                self.connection.settimeout(10)
                jpeg = self.rfile.read(size)
                if len(jpeg) != size:
                    raise ValueError('Incomplete image')
                self.reply(200, recognize(jpeg))
            finally:
                inference_lock.release()
        except (ValueError, OSError):
            self.reply(400, {'error': 'INVALID_IMAGE'})
        except Exception as error:
            print(json.dumps({'event': 'INFERENCE_FAILED', 'type': type(error).__name__}), flush=True)
            self.reply(503, {'error': 'INFERENCE_FAILED'})

    def log_message(self, *_):
        pass


def load_model():
    global model, model_sha
    import numpy as np
    import torch
    from ultralytics import YOLO
    model_sha = hashlib.sha256(MODEL_PATH.read_bytes()).hexdigest()
    if model_sha != 'f087d37907ba756561b02f423bd60d6178299eaf3f3737a2153cc5833bf57275':
        raise RuntimeError('Model checksum mismatch')
    torch.set_num_threads(4)
    model = YOLO(str(MODEL_PATH))
    if model.names.get(0) != 'green_boat_hull':
        raise RuntimeError('Unexpected model classes')
    model.predict(np.zeros((640, 640, 3), np.uint8), device='cpu', imgsz=640, verbose=False)


def serve_pipe():
    # Private parent/child channel. Diagnostics must never mix with the JSON replies.
    output = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        load_model()
        for line in sys.stdin.buffer:
            try:
                if len(line) > 4 * 1024 * 1024 + 2:
                    raise ValueError('Frame too large')
                response = recognize(base64.b64decode(line.strip(), validate=True))
                encoded = json.dumps(response, allow_nan=False)
            except Exception as error:
                encoded = json.dumps({'error': type(error).__name__})
            print(encoded, file=output, flush=True)


def main():
    global token
    if sys.argv[1:] == ['--stdio']:
        serve_pipe()
        return
    token = os.environ.get('GREEN_BOAT_TOKEN', '')
    if len(token) < 32:
        raise RuntimeError('Missing internal authentication token')
    load_model()
    print(json.dumps({'event': 'GREEN_BOAT_READY', 'model': MODEL_ID,
                      'modelSha256': model_sha, 'device': 'cpu'}), flush=True)
    ThreadingHTTPServer(('127.0.0.1', 18084), Handler).serve_forever()


if __name__ == '__main__':
    main()
