import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)) >>> 0, chunk.length - 4);
  return chunk;
}

export function makeSyntheticPng(width = 40, height = 30, leftColor = 20, rightColor = 180) {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4 + 1;
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    rows[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const c = x < width / 2 ? leftColor : rightColor;
      const offset = y * stride + 1 + x * 4;
      rows[offset] = c;
      rows[offset + 1] = (y * 5) & 0xff;
      rows[offset + 2] = 255 - c;
      rows[offset + 3] = 255;
    }
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function createStubPythonSite(siteDir) {
  await mkdir(path.join(siteDir, 'PIL'), { recursive: true });
  await mkdir(path.join(siteDir, 'torchvision'), { recursive: true });

  // Pure-Python stdlib PNG reader stub for PIL.Image so real scripts/visual-controls.py runs end-to-end.
  await writeFile(path.join(siteDir, 'PIL', '__init__.py'), `
from . import Image

class ImageDraw:
    @staticmethod
    def Draw(im): return None

class ImageFont:
    @staticmethod
    def truetype(*args, **kwargs):
        raise OSError("stub font disabled in offline broker fixture")
`);
  await writeFile(path.join(siteDir, 'PIL', 'Image.py'), `
import struct, zlib

class Resampling:
    BILINEAR = 2

class FakeImage:
    def __init__(self, width, height, data=None, fmt="PNG"):
        self.width = width
        self.height = height
        self.size = (width, height)
        self.format = fmt
        self._data = data if data is not None else bytes([20, 40, 60] * max(1, width * height))
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def convert(self, mode): return FakeImage(self.width, self.height, self._data, self.format)
    def resize(self, size, resample=None): return FakeImage(size[0], size[1], None, self.format)
    def paste(self, im, box=None): pass
    def crop(self, box):
        l, t, r, b = [int(round(v)) for v in box]
        w = max(1, r - l)
        h = max(1, b - t)
        # Non-uniform pixels so getextrema() reports lo != hi
        data = bytes([(i * 17) & 255 for i in range(w * h * 3)])
        return FakeImage(w, h, data, self.format)
    def getextrema(self): return ((0, 255), (0, 255), (0, 255))
    def tobytes(self): return self._data
    def load(self):
        data = self._data
        w = self.width
        class Px:
            def __getitem__(self, xy):
                idx = (xy[1] * w + xy[0]) * 3
                if idx + 2 < len(data):
                    return (data[idx], data[idx + 1], data[idx + 2])
                return (10, 20, 30)
        return Px()

def new(mode, size, color=(0,0,0)):
    return FakeImage(size[0], size[1])

def open(fp):
    raw = fp.read()
    if len(raw) < 24 or raw[:8] != b"\\x89PNG\\r\\n\\x1a\\n":
        raise ValueError("Not a PNG")
    w, h = struct.unpack(">II", raw[16:24])
    # Embed raw hash into pixel bytes so different PNGs produce distinct frames
    seed = zlib.crc32(raw) & 255
    data = bytes([((i * 13 + seed) & 255) for i in range(min(w * h * 3, 12000))])
    return FakeImage(w, h, data, "PNG")
`);

  await writeFile(path.join(siteDir, 'numpy.py'), `
def array(obj): return obj
`);

  await writeFile(path.join(siteDir, 'vision_glyphs.py'), `
class WindowsGlyphs:
    def match(self, crop):
        return "Search"
`);

  await writeFile(path.join(siteDir, 'torchvision', '__init__.py'), '');
  await writeFile(path.join(siteDir, 'torchvision', 'ops.py'), `
def nms(boxes, scores, iou):
    return list(range(len(boxes)))
`);

  await writeFile(path.join(siteDir, 'torch.py'), `
import json, os, time
from pathlib import Path

float16 = "float16"
float32 = "float32"

class cuda:
    @staticmethod
    def is_available():
        return os.environ.get("WCU_FAKE_CUDA", "0") == "1"

def get_num_threads(): return 8
def set_num_threads(n): pass

class _Ctx:
    def __enter__(self): return self
    def __exit__(self, *args): return False

def inference_mode(): return _Ctx()

class _Jit:
    @staticmethod
    def optimized_execution(flag): return _Ctx()
    @staticmethod
    def load(weights, map_location="cpu"):
        trace = os.environ.get("WCU_VISION_TRACE_FILE")
        if trace:
            with open(trace, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"event": "spawn", "pid": os.getpid(), "device": map_location}) + "\\n")
        class _Detector:
            def eval(self): return self
            def __call__(self, batch):
                delay_file = os.environ.get("WCU_VISION_DELAY_MS_FILE")
                if delay_file and Path(delay_file).is_file():
                    ms = int(Path(delay_file).read_text(encoding="utf-8").strip() or "0")
                    if ms > 0:
                        time.sleep(ms / 1000.0)
                if trace:
                    with open(trace, "a", encoding="utf-8") as fh:
                        fh.write(json.dumps({"event": "detect", "pid": os.getpid(), "device": map_location}) + "\\n")
                return [_Arr("cpu")] * 6
        return _Detector()

jit = _Jit()

# Hook Parser.detect via sitecustomize? No: return tiny tensor-like objects so
# real Parser.detect runs through stride loop cleanly!
class _Arr:
    def __init__(self, data):
        self._data = data
        self.shape = (1, 1)
    def permute(self, *args): return self
    def __getitem__(self, item): return self
    def to(self, *args, **kwargs): return self
    def float(self): return self
    def __truediv__(self, other): return self
    def __mul__(self, other): return self
    def __add__(self, other): return self
    def __sub__(self, other): return self
    def __gt__(self, other): return True
    def sigmoid(self): return self
    def round(self): return self
    def int(self): return self
    def cpu(self): return self
    def tolist(self): return [[4, 4, 24, 20]]
    def __len__(self): return 1
    def __iter__(self): return iter([self, self, self, self])

def from_numpy(x): return _Arr(x)
def arange(n, device="cpu"): return _Arr([0.0])
def meshgrid(*args, indexing="ij"): return (_Arr([0.0]), _Arr([0.0]))
def stack(items, dim=-1): return _Arr([[4, 4, 24, 20]])
def cat(items): return _Arr([[4, 4, 24, 20]])
`);

  // Fake huggingface_hub and transformers so root=None runs fully offline!
  await writeFile(path.join(siteDir, 'huggingface_hub.py'), `
def hf_hub_download(*args, **kwargs):
    return "fake-detector.pt"
`);
  await writeFile(path.join(siteDir, 'transformers.py'), `
class _Batch:
    def __init__(self, n):
        self._n = n
        self.input_ids = self
        self.pixel_values = self
    def to(self, *args, **kwargs): return self

class _Processor:
    def __call__(self, text=None, **kwargs):
        return _Batch(len(text or []))
    def batch_decode(self, ids, skip_special_tokens=True):
        return ["Search" for _ in range(len(ids))]

class _Model:
    dtype = "float32"
    def eval(self): return self
    def to(self, *args, **kwargs): return self
    def generate(self, input_ids=None, **kwargs):
        return [[1] for _ in range(getattr(input_ids, "_n", 1))]

class AutoModelForCausalLM:
    @staticmethod
    def from_pretrained(*args, **kwargs):
        return _Model()

class AutoProcessor:
    @staticmethod
    def from_pretrained(*args, **kwargs):
        return _Processor()
`);

}
