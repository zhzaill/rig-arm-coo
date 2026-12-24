"""One search per process. Base64 JPEG lines -> JSON hints.

Each input line yields exactly one output line:
    {"count": N, "boxes": [[x, y, w, h], ...], "t": <time.monotonic() seconds>}

`boxes` are the raw Haar detectMultiScale candidates mapped back to the decoded
input image's pixel coordinates. `t` is taken when the frame line arrives (the
sampling instant, an upper bound on exposure time). Nothing is written to disk.
A bad line still produces {"count": 0, "boxes": []} plus "error", never a crash.
"""
import base64
import json
import os
import sys
import time

os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = "1048576"
import cv2
import numpy as np

MAX_SIDE = 480
CASCADE = "haarcascade_frontalface_default.xml"


def find_faces(cascade, jpeg):
    """Return candidate boxes [[x, y, w, h], ...] in decoded image pixels."""
    gray = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_GRAYSCALE)
    if gray is None:
        raise ValueError("not a decodable JPEG")
    height, width = gray.shape[:2]
    scale = MAX_SIDE / max(height, width) if max(height, width) > MAX_SIDE else 1.0
    work = gray if scale == 1.0 else cv2.resize(gray, None, fx=scale, fy=scale,
                                                interpolation=cv2.INTER_AREA)
    faces = cascade.detectMultiScale(cv2.equalizeHist(work), scaleFactor=1.1,
                                     minNeighbors=6, minSize=(24, 24))
    boxes = []
    for x, y, w, h in faces:
        # detectMultiScale works on the possibly downscaled image; map its raw
        # box back to the original frame and keep it inside the image bounds.
        x0 = max(0, min(width, int(round(x / scale))))
        y0 = max(0, min(height, int(round(y / scale))))
        x1 = max(0, min(width, int(round((x + w) / scale))))
        y1 = max(0, min(height, int(round((y + h) / scale))))
        if x1 > x0 and y1 > y0:
            boxes.append([x0, y0, x1 - x0, y1 - y0])
    return boxes


def count_faces(cascade, jpeg):
    """Legacy helper: just the number of frontal-face candidates."""
    return len(find_faces(cascade, jpeg))


def hint(cascade, jpeg, sampled):
    """One JSON-safe hint for one frame; detector errors never raise."""
    boxes = []
    error = None
    try:
        boxes = find_faces(cascade, jpeg)
    except Exception as exc:  # noqa: BLE001 - one bad frame must not kill the stream
        error = type(exc).__name__
    result = {"count": len(boxes), "boxes": boxes, "t": sampled}
    if error:
        result["error"] = error
    return result


def main():
    model = cv2.CascadeClassifier(cv2.data.haarcascades + CASCADE)
    if model.empty():
        print("face_hint: Haar cascade failed to load", file=sys.stderr, flush=True)
    for frame in sys.stdin.buffer:
        sampled = round(time.monotonic(), 3)
        try:
            jpeg = base64.b64decode(frame.strip(), validate=True)
        except Exception as exc:  # noqa: BLE001 - keep one output line per input line
            result = {"count": 0, "boxes": [], "t": sampled, "error": type(exc).__name__}
        else:
            result = hint(model, jpeg, sampled)
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
