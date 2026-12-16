import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import {
  PREPARED_LICENSE_FILES,
  PREPARED_MODEL_HASHES,
  VISION_CHECK_ROUTE,
  VISION_PACKAGES,
  checkVisionEnvironment,
  createVisionCheckHandler,
  pythonVersionState,
  resolveVisionSwitch,
  verifyPreDispatchVisual,
  verifyPreparedModels,
} from '../../../mcp/vision-check.mjs';
import {
  controlRegion,
  verifyVisualGuard,
  windowPixels,
} from '../../../mcp/visual-controls.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const PYTHON = process.env.PYTHON || 'python';

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)) >>> 0, chunk.length - 4);
  return chunk;
}

function renderSplitPng(leftColor, rightColor, filter = 0) {
  const width = 80;
  const height = 60;
  const stride = width * 4 + 1;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    rows[y * stride] = filter;
    let prior = [0, 0, 0, 0];
    for (let x = 0; x < width; x++) {
      const c = x < width / 2 ? leftColor : rightColor;
      const px = [c, y, c, 255];
      for (let ch = 0; ch < 4; ch++) {
        rows[y * stride + 1 + x * 4 + ch] = (px[ch] - (filter === 1 ? prior[ch] : 0)) & 0xff;
      }
      prior = px;
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function runPythonSnippet(code, env = {}) {
  const out = execFileSync(PYTHON, ['-c', code], {
    cwd: REPO_ROOT,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', ...env },
    encoding: 'utf8',
    windowsHide: true,
  });
  return JSON.parse(out.trim().split(/\r?\n/).at(-1));
}

// ---------------------------------------------------------------------------
// 1. 5-file SHA-256 hash parity (JS <-> Python), tamper rejection, and licenses
// ---------------------------------------------------------------------------
async function testFiveFileHashesAndLicenses(root) {
  const pyInfo = runPythonSnippet(`
import importlib.util, json
from pathlib import Path
src = Path("scripts/visual-controls.py").resolve()
spec = importlib.util.spec_from_file_location("vc", src)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps({"hashes": mod.PREPARED_HASHES, "model": mod.MODEL, "revision": mod.REVISION, "florence": mod.FLORENCE}))
`);

  assert.deepEqual(pyInfo.hashes, PREPARED_MODEL_HASHES, 'JS and Python 5-file SHA-256 maps must be identical');
  assert.equal(Object.keys(PREPARED_MODEL_HASHES).length, 5);
  for (const [name, digest] of Object.entries(PREPARED_MODEL_HASHES)) {
    assert.match(digest, /^[0-9a-f]{64}$/, `Digest for ${name} must be 64-char lowercase SHA-256`);
  }

  // Test tamper detection in both Node verifyPreparedModels() and Python verified_file().
  const badDir = path.join(root, 'tampered-models');
  await mkdir(path.join(badDir, 'caption'), { recursive: true });
  for (const name of Object.keys(PREPARED_MODEL_HASHES)) {
    await writeFile(path.join(badDir, ...name.split('/')), `corrupted-${name}`);
  }
  await writeFile(path.join(badDir, 'detector-LICENSE'), 'AGPL');
  await writeFile(path.join(badDir, 'caption', 'LICENSE'), 'MIT');
  // Deliberately omit florence-LICENSE to test license reporting.

  const nodeReport = await verifyPreparedModels(badDir);
  assert.equal(nodeReport.ok, false);
  assert.equal(nodeReport.missing.length, 0);
  assert.deepEqual([...nodeReport.mismatched].sort(), Object.keys(PREPARED_MODEL_HASHES).sort());
  assert.deepEqual(nodeReport.licenses.present, ['detector-LICENSE', 'caption/LICENSE']);
  assert.deepEqual(nodeReport.licenses.missing, ['florence-LICENSE']);

  // Verify Python verified_file rejects every single one of the 5 corrupted files,
  // and passes when all 5 match their pinned hashes (tested against isolated hash fixture).
  const pyVerify = runPythonSnippet(`
import hashlib, importlib.util, json
from pathlib import Path

src = Path("scripts/visual-controls.py").resolve()
spec = importlib.util.spec_from_file_location("vc", src)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

bad_dir = Path(${JSON.stringify(badDir)})
rejected = []
for name in mod.PREPARED_HASHES:
    try:
        mod.verified_file(bad_dir, name)
    except ValueError as err:
        assert "Unexpected contents of " + name in str(err)
        rejected.append(name)

# Positive + single-file-tamper proof using real verify_prepared_files() logic
good_dir = Path(${JSON.stringify(path.join(root, 'good-models'))})
(good_dir / "caption").mkdir(parents=True, exist_ok=True)
custom_hashes = {}
for name in mod.PREPARED_HASHES:
    p = good_dir / name
    data = ("valid-fixture-" + name).encode("utf-8")
    p.write_bytes(data)
    custom_hashes[name] = hashlib.sha256(data).hexdigest()

orig = mod.PREPARED_HASHES
mod.PREPARED_HASHES = custom_hashes
try:
    verified = mod.verify_prepared_files(good_dir)
    assert len(verified) == 5
    # Flip 1 byte in caption/modeling_florence2.py and confirm immediate rejection
    target = good_dir / "caption/modeling_florence2.py"
    target.write_bytes(target.read_bytes() + b"!")
    tamper_caught = False
    try:
        mod.verify_prepared_files(good_dir)
    except ValueError as err:
        tamper_caught = "caption/modeling_florence2.py" in str(err)
finally:
    mod.PREPARED_HASHES = orig

print(json.dumps({"rejected": sorted(rejected), "tamperCaught": tamper_caught}))
`);
  assert.deepEqual(pyVerify.rejected, Object.keys(PREPARED_MODEL_HASHES).sort());
  assert.equal(pyVerify.tamperCaught, true);

  // Verify license provenance in scripts/visual-controls.py and THIRD_PARTY.md.
  const pySource = await readFile(path.join(REPO_ROOT, 'scripts', 'visual-controls.py'), 'utf8');
  for (const lic of PREPARED_LICENSE_FILES) {
    assert.ok(pySource.includes(lic) || (lic === 'caption/LICENSE' && pySource.includes('"LICENSE"')),
      `prepare() must persist ${lic}`);
  }
  const thirdParty = await readFile(path.join(REPO_ROOT, 'THIRD_PARTY.md'), 'utf8');
  assert.match(thirdParty, /OmniParser/i);
  assert.match(thirdParty, /Florence-2/i);
  assert.match(thirdParty, /Segoe MDL2/i);
}

// ---------------------------------------------------------------------------
// 2. CPU / CUDA device selection & automatic runtime fallback + vision-parser.py
// ---------------------------------------------------------------------------
async function testCpuCudaFallbackAndCropValidation() {
  const result = runPythonSnippet(`
import importlib.util, io, json, os, sys
from pathlib import Path
from types import ModuleType

src = Path("scripts/visual-controls.py").resolve()
spec = importlib.util.spec_from_file_location("vc", src)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Inject lightweight fake torch, PIL, numpy, torchvision, transformers, huggingface_hub, vision_glyphs
def make_fake_env(cuda_available=False, fail_cuda_load=False, fail_cuda_detect=False, fail_cuda_caption=False):
    events = []
    torch_mod = ModuleType("torch")
    torch_mod.float16 = "float16"
    torch_mod.float32 = "float32"
    torch_mod._threads = 8
    class _Cuda:
        @staticmethod
        def is_available(): return cuda_available
    torch_mod.cuda = _Cuda()
    torch_mod.get_num_threads = lambda: torch_mod._threads
    def set_threads(n):
        torch_mod._threads = n
        events.append(("set_num_threads", n))
    torch_mod.set_num_threads = set_threads
    class _Ctx:
        def __enter__(self): return self
        def __exit__(self, *a): return False
    torch_mod.inference_mode = lambda: _Ctx()
    class _Arr:
        def __init__(self, device="cpu"):
            self.device = device
            self.shape = (1, 1)
        def permute(self, *a): return self
        def __getitem__(self, i): return self
        def to(self, dev, *a, **kw): return _Arr(dev)
        def float(self): return self
        def __truediv__(self, o): return self
        def __mul__(self, o): return self
        def __add__(self, o): return self
        def __sub__(self, o): return self
        def __gt__(self, o): return True
        def sigmoid(self): return self
        def round(self): return self
        def int(self): return self
        def cpu(self): return _Arr("cpu")
        def tolist(self): return [[2, 2, 18, 18]]
        def __len__(self): return 1
        def __iter__(self): return iter([self, self, self, self])
    torch_mod.from_numpy = lambda x: _Arr("cpu")
    torch_mod.arange = lambda n, device="cpu": _Arr(device)
    torch_mod.meshgrid = lambda *a, indexing="ij": (_Arr(), _Arr())
    torch_mod.stack = lambda items, dim=-1: _Arr()
    torch_mod.cat = lambda items: _Arr()

    class _Detector:
        def __init__(self, dev): self.dev = dev
        def eval(self): return self
        def to(self, dev):
            events.append(("detector.to", dev))
            self.dev = dev
            return self
        def __call__(self, batch):
            events.append(("detect", self.dev, batch.device))
            if fail_cuda_detect and self.dev == "cuda":
                raise RuntimeError("CUDA kernel failed during detect")
            return [_Arr(self.dev)] * 6

    class _Jit:
        @staticmethod
        def optimized_execution(flag): return _Ctx()
        @staticmethod
        def load(weights, map_location="cpu"):
            events.append(("jit.load", map_location))
            if fail_cuda_load and map_location == "cuda":
                raise RuntimeError("CUDA out of memory")
            return _Detector(map_location)
    torch_mod.jit = _Jit()

    class _Captioner:
        def __init__(self, dev="cpu"):
            self.dev = dev
            self.dtype = "float16" if dev == "cuda" else "float32"
        def eval(self): return self
        def to(self, dev, dtype=None):
            events.append(("captioner.to", dev))
            self.dev = dev
            self.dtype = dtype or ("float16" if dev == "cuda" else "float32")
            return self
        def generate(self, input_ids=None, pixel_values=None, **kw):
            events.append(("caption.generate", self.dev))
            if fail_cuda_caption and self.dev == "cuda":
                raise RuntimeError("CUDA OOM in Florence")
            return [[1, 2]]

    class _Batch:
        def __init__(self):
            self.input_ids = _Arr("cpu")
            self.pixel_values = _Arr("cpu")

    class _Processor:
        def __call__(self, **kw): return _Batch()
        def batch_decode(self, ids, skip_special_tokens=True): return ["settings icon"]

    transformers_mod = ModuleType("transformers")
    class _AutoModel:
        @staticmethod
        def from_pretrained(*a, **kw): return _Captioner("cpu")
    class _AutoProc:
        @staticmethod
        def from_pretrained(*a, **kw): return _Processor()
    transformers_mod.AutoModelForCausalLM = _AutoModel
    transformers_mod.AutoProcessor = _AutoProc

    hf_mod = ModuleType("huggingface_hub")
    hf_mod.hf_hub_download = lambda *a, **kw: "fake/model.pt"

    glyph_mod = ModuleType("vision_glyphs")
    class _Glyphs:
        def match(self, crop): return None
    glyph_mod.WindowsGlyphs = _Glyphs

    pil_pkg = ModuleType("PIL")
    pil_img = ModuleType("PIL.Image")
    class _Resampling: BILINEAR = 2
    class _Img:
        def __init__(self, size=(40, 40)):
            self.size = size
            self.width, self.height = size
        def resize(self, size, resample=None): return _Img(size)
        def paste(self, im): pass
    pil_img.Resampling = _Resampling
    pil_img.new = lambda mode, size, color=None: _Img(size)
    pil_pkg.Image = pil_img

    np_mod = ModuleType("numpy")
    np_mod.array = lambda x: x

    tv_pkg = ModuleType("torchvision")
    tv_ops = ModuleType("torchvision.ops")
    tv_ops.nms = lambda b, s, iou: [0]
    tv_pkg.ops = tv_ops

    sys.modules.update({
        "torch": torch_mod,
        "transformers": transformers_mod,
        "huggingface_hub": hf_mod,
        "vision_glyphs": glyph_mod,
        "PIL": pil_pkg,
        "PIL.Image": pil_img,
        "numpy": np_mod,
        "torchvision": tv_pkg,
        "torchvision.ops": tv_ops,
    })
    return events, _Img

outcomes = {}

# Case 1: auto + no CUDA -> cpu (threads capped <= 4)
os.environ["WCU_VISION_DEVICE"] = "auto"
events, Img = make_fake_env(cuda_available=False)
p = mod.Parser(None)
outcomes["autoNoCuda"] = {"device": p.device, "threads": sys.modules["torch"]._threads}

# Case 2: auto + CUDA available -> cuda
os.environ["WCU_VISION_DEVICE"] = "auto"
events, Img = make_fake_env(cuda_available=True)
p = mod.Parser(None)
outcomes["autoWithCuda"] = {"device": p.device}

# Case 3: auto + CUDA load failure -> automatic fallback to cpu
os.environ["WCU_VISION_DEVICE"] = "auto"
events, Img = make_fake_env(cuda_available=True, fail_cuda_load=True)
p = mod.Parser(None)
outcomes["autoCudaLoadFallback"] = {"device": p.device, "loads": [e for e in events if e[0] == "jit.load"]}

# Case 4: auto + CUDA detect failure -> automatic fallback to cpu
os.environ["WCU_VISION_DEVICE"] = "auto"
events, Img = make_fake_env(cuda_available=True, fail_cuda_detect=True)
p = mod.Parser(None)
boxes = p.detect(Img((40, 40)))
outcomes["autoCudaDetectFallback"] = {"device": p.device, "boxes": len(boxes)}

# Case 5: auto + CUDA caption failure -> automatic fallback to cpu
os.environ["WCU_VISION_DEVICE"] = "auto"
events, Img = make_fake_env(cuda_available=True, fail_cuda_caption=True)
p = mod.Parser(None)
labels = p.describe([Img((20, 20))])
outcomes["autoCudaCaptionFallback"] = {"device": p.device, "labels": labels}

# Case 6: explicit cpu overrides available CUDA
os.environ["WCU_VISION_DEVICE"] = "cpu"
events, Img = make_fake_env(cuda_available=True)
p = mod.Parser(None)
outcomes["explicitCpu"] = {"device": p.device}

# Case 7: explicit cuda with CUDA unavailable -> RuntimeError
os.environ["WCU_VISION_DEVICE"] = "cuda"
make_fake_env(cuda_available=False)
try:
    mod.Parser(None)
    outcomes["explicitCudaMissing"] = "unexpected-success"
except RuntimeError as err:
    outcomes["explicitCudaMissing"] = str(err)

# Case 8: invalid device -> ValueError
os.environ["WCU_VISION_DEVICE"] = "tpu"
make_fake_env(cuda_available=False)
try:
    mod.Parser(None)
    outcomes["invalidDevice"] = "unexpected-success"
except ValueError as err:
    outcomes["invalidDevice"] = str(err)

print(json.dumps(outcomes))
`);

  assert.equal(result.autoNoCuda.device, 'cpu');
  assert.equal(result.autoNoCuda.threads, 4);
  assert.equal(result.autoWithCuda.device, 'cuda');
  assert.equal(result.autoCudaLoadFallback.device, 'cpu');
  assert.deepEqual(result.autoCudaLoadFallback.loads, [['jit.load', 'cuda'], ['jit.load', 'cpu']]);
  assert.equal(result.autoCudaDetectFallback.device, 'cpu');
  assert.equal(result.autoCudaDetectFallback.boxes, 1);
  assert.equal(result.autoCudaCaptionFallback.device, 'cpu');
  assert.deepEqual(result.autoCudaCaptionFallback.labels, ['settings icon']);
  assert.equal(result.explicitCpu.device, 'cpu');
  assert.match(result.explicitCudaMissing, /CUDA/i);
  assert.equal(result.invalidDevice, 'WCU_VISION_DEVICE must be auto, cpu or cuda');

  // Verify scripts/vision-parser.py compatibility entry point runs cleanly.
  const helpOut = execFileSync(PYTHON, ['scripts/vision-parser.py', '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(helpOut, /--prepare/);
}

// ---------------------------------------------------------------------------
// 3. Glyph table & audit verification (zero desktop access, no ML model needed)
// ---------------------------------------------------------------------------
async function testGlyphsAndAuditContract() {
  const glyphAudit = runPythonSnippet(`
import ast, importlib.util, json, sys
from pathlib import Path
from types import ModuleType

glyph_src = Path("scripts/vision_glyphs.py").read_text(encoding="utf-8")
audit_src = Path("test/vision-glyph-audit.py").read_text(encoding="utf-8")
# Parse AST to confirm syntax integrity of both files even without optional Pillow/numpy installed
ast.parse(glyph_src)
ast.parse(audit_src)

# Check whether Pillow + numpy are available in this Python; otherwise stub minimally to audit GLYPHS table & missing-font fallback
has_pil_np = True
try:
    import numpy, PIL
except ImportError:
    has_pil_np = False
    np_mod = ModuleType("numpy")
    pil_pkg = ModuleType("PIL")
    pil_pkg.Image = ModuleType("PIL.Image")
    pil_pkg.ImageDraw = ModuleType("PIL.ImageDraw")
    pil_pkg.ImageFont = ModuleType("PIL.ImageFont")
    sys.modules["numpy"] = np_mod
    sys.modules["PIL"] = pil_pkg

spec = importlib.util.spec_from_file_location("vision_glyphs", Path("scripts/vision_glyphs.py").resolve())
gmod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gmod)

missing_font = gmod.WindowsGlyphs(font_path=Path("__nonexistent_segmdl2_font__.ttf"))
assert missing_font.templates is None
assert missing_font.match(object()) is None

# If real Pillow + numpy + segmdl2.ttf exist, also verify real offline template matching & digit rejection (zero desktop!)
real_match = None
if has_pil_np:
    import os
    from PIL import Image, ImageDraw, ImageFont
    font_file = Path(os.environ.get("WINDIR", "")) / "Fonts" / "segmdl2.ttf"
    if font_file.is_file():
        wg = gmod.WindowsGlyphs(font_path=font_file)
        font = ImageFont.truetype(str(font_file), 24)
        crop = Image.new("RGB", (48, 44), "#ffffff")
        ImageDraw.Draw(crop).text((24, 22), chr(0xE721), anchor="mm", font=font, fill="#161616")
        real_match = wg.match(crop)

print(json.dumps({
    "count": len(gmod.GLYPHS),
    "undo": gmod.GLYPHS.get(0xE7A7),
    "redo": gmod.GLYPHS.get(0xE7A6),
    "search": gmod.GLYPHS.get(0xE721),
    "save": gmod.GLYPHS.get(0xE74E),
    "hasPilNp": has_pil_np,
    "realMatch": real_match,
}))
`);

  assert.equal(glyphAudit.count, 21, 'Segoe MDL2 Assets glyph vocabulary must retain all 21 symbols');
  assert.equal(glyphAudit.undo, 'Undo');
  assert.equal(glyphAudit.redo, 'Redo');
  assert.equal(glyphAudit.search, 'Search');
  assert.equal(glyphAudit.save, 'Save');
  if (glyphAudit.realMatch !== null) {
    assert.equal(glyphAudit.realMatch, 'Search');
  }
}

// ---------------------------------------------------------------------------
// 4. vision-check.mjs probe, HTTP handler & pre-dispatch local image verification
// ---------------------------------------------------------------------------
async function testVisionCheckAndPreDispatch(root) {
  assert.equal(VISION_CHECK_ROUTE, '/api/vision-check');
  assert.equal(VISION_PACKAGES.length, 9);
  assert.equal(pythonVersionState('3.10.14'), 'old');
  assert.equal(pythonVersionState('3.11.9'), 'ok');
  assert.equal(pythonVersionState('3.12.7'), 'ok');
  assert.equal(pythonVersionState('3.13.2'), 'ok');
  assert.equal(pythonVersionState('3.14.1'), 'new');
  assert.equal(pythonVersionState('invalid'), null);

  // Default vs explicit switch semantics
  const defaultSwitch = resolveVisionSwitch({}, {});
  assert.deepEqual(defaultSwitch, {
    enabled: false,
    explicit: false,
    fallbackMode: 'auto',
    automaticFallback: false,
    device: 'auto',
  });
  const explicitSwitch = resolveVisionSwitch(
    { vision: { enabled: true, fallbackMode: 'explicit', device: 'cpu' } },
    {},
  );
  assert.deepEqual(explicitSwitch, {
    enabled: true,
    explicit: true,
    fallbackMode: 'explicit',
    automaticFallback: false,
    device: 'cpu',
  });
  const autoEnabledSwitch = resolveVisionSwitch(
    { vision: { enabled: true, fallbackMode: 'auto' } },
    {},
  );
  assert.equal(autoEnabledSwitch.automaticFallback, true);

  // checkVisionEnvironment with prepared dir, cached, and download + HF_ENDPOINT
  const modelDir = path.join(root, 'check-models');
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(modelDir, 'detector.pt'), 'stub');

  let reachedEndpoint = null;
  const preparedCheck = await checkVisionEnvironment({
    settings: { vision: { enabled: true, fallbackMode: 'explicit', python: 'custom-py', modelDir } },
    env: { ...process.env, WCU_DATA_DIR: path.join(root, 'empty-data'), WCU_VISION_MODELS: '', WCU_VISION_PYTHON: '' },
    probe: async (py) => ({ found: true, version: '3.12.4', executable: py, missing: ['timm'], cached: false }),
    reach: async (ep) => { reachedEndpoint = ep; return true; },
    verifyModels: true,
  });
  assert.equal(preparedCheck.ok, true);
  assert.equal(preparedCheck.enabled, true);
  assert.equal(preparedCheck.fallbackMode, 'explicit');
  assert.equal(preparedCheck.models, 'prepared');
  assert.equal(preparedCheck.modelsFolder, modelDir);
  assert.equal(preparedCheck.reachable, null);
  assert.equal(reachedEndpoint, null);
  assert.deepEqual(preparedCheck.missing, ['timm']);
  assert.equal(preparedCheck.modelIntegrity.ok, false);

  const downloadCheck = await checkVisionEnvironment({
    settings: { vision: { enabled: false } },
    env: { WCU_DATA_DIR: path.join(root, 'empty-data-2'), HF_ENDPOINT: 'https://hf-mirror.example' },
    probe: async () => ({ found: true, version: '3.13.1', executable: '/usr/bin/python', missing: [], cached: false }),
    reach: async (ep) => { reachedEndpoint = ep; return true; },
  });
  assert.equal(downloadCheck.models, 'download');
  assert.equal(downloadCheck.endpoint, 'https://hf-mirror.example');
  assert.equal(downloadCheck.reachable, true);
  assert.equal(reachedEndpoint, 'https://hf-mirror.example');

  // HTTP handler: 403 untrusted, 405 unsupported method, 200 GET (no probe), 200 POST (probe)
  let probeCalls = 0;
  const handler = createVisionCheckHandler({
    settings: () => ({ vision: { enabled: true, fallbackMode: 'explicit' } }),
    check: async ({ settings }) => {
      probeCalls++;
      return { ok: true, enabled: settings.vision.enabled, fallbackMode: settings.vision.fallbackMode };
    },
  });
  const callHttp = async ({ method, headers = {} }) => {
    let statusCode, body;
    await handler(
      { method, headers, socket: { remoteAddress: '127.0.0.1' } },
      {
        writeHead(code) { statusCode = code; },
        end(data) { body = JSON.parse(data); },
      },
    );
    return { statusCode, body };
  };
  assert.equal((await callHttp({ method: 'GET', headers: { host: '127.0.0.1:1234' } })).statusCode, 403);
  const trusted = { host: '127.0.0.1:1234', 'x-wcu-request': '1' };
  const getRes = await callHttp({ method: 'GET', headers: trusted });
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.enabled, true);
  assert.equal(getRes.body.fallbackMode, 'explicit');
  assert.equal(probeCalls, 0);
  assert.equal((await callHttp({ method: 'PUT', headers: trusted })).statusCode, 405);
  const postRes = await callHttp({ method: 'POST', headers: trusted });
  assert.equal(postRes.statusCode, 200);
  assert.equal(postRes.body.ok, true);
  assert.equal(probeCalls, 1);

  // Pre-dispatch local image & backend re-verification:
  // translation/offset pass, outside animation pass, ROI pixel change reject,
  // size/scale/backend/expiry reject, explicit opt-out switch semantics.
  const basePng = renderSplitPng(20, 60, 0);
  const baseBounds = { x: 100, y: 80, width: 160, height: 120 };
  const controlBox = { x: 215, y: 110, width: 42, height: 48 }; // right half
  const pixels = windowPixels(basePng);
  const region = controlRegion(pixels, baseBounds, controlBox);
  assert.ok(region && region.digest);
  const guard = {
    digest: createHash('sha256').update(basePng).digest('hex'),
    region,
    imageScale: 0.5,
    method: 'printwindow',
    width: baseBounds.width,
    height: baseBounds.height,
    dx: 136,
    dy: 54,
    expires: Date.now() + 60_000,
    pid: 45,
  };

  // Exact match + window translation (+120, -30) -> passes and shifts click coords!
  const translated = verifyPreDispatchVisual({
    guard,
    bytes: basePng,
    bounds: { x: 220, y: 50, width: 160, height: 120 },
    imageScale: 0.5,
    method: 'printwindow',
    processId: 45,
    backendKey: 'local-windows',
    expectedBackendKey: 'local-windows',
  });
  assert.equal(translated.ok, true);
  assert.equal(translated.matchedBy, 'whole-image');
  assert.equal(translated.x, 356);
  assert.equal(translated.y, 104);

  // Outside animation (left side changed, right side button unchanged, filter=1) -> passes via local region digest!
  const animatedPng = renderSplitPng(240, 60, 1);
  const animated = verifyPreDispatchVisual({
    guard,
    bytes: animatedPng,
    bounds: { x: 220, y: 50, width: 160, height: 120 },
    imageScale: 0.5,
    method: 'printwindow',
    processId: 45,
    backendKey: 'local-windows',
    expectedBackendKey: 'local-windows',
  });
  assert.equal(animated.ok, true);
  assert.equal(animated.matchedBy, 'region');
  assert.equal(animated.x, 356);

  // Inside button pixel change -> rejected with WCU_VISUAL_STALE!
  const changedButtonPng = renderSplitPng(240, 210, 0);
  const changed = verifyPreDispatchVisual({
    guard,
    bytes: changedButtonPng,
    bounds: baseBounds,
    imageScale: 0.5,
    method: 'printwindow',
    processId: 45,
  });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'WCU_VISUAL_STALE');

  // Size / scale / pid / backendKey / expiry mismatches -> rejected!
  assert.equal(verifyVisualGuard(guard, basePng, { bounds: { ...baseBounds, width: 161 }, imageScale: 0.5, method: 'printwindow', processId: 45 }).code, 'WCU_VISUAL_STALE');
  assert.equal(verifyVisualGuard(guard, basePng, { bounds: baseBounds, imageScale: 1.0, method: 'printwindow', processId: 45 }).code, 'WCU_VISUAL_STALE');
  assert.equal(verifyVisualGuard(guard, basePng, { bounds: baseBounds, imageScale: 0.5, method: 'printwindow', processId: 99 }).code, 'WCU_VISUAL_STALE');
  assert.equal(verifyVisualGuard(guard, basePng, { bounds: baseBounds, imageScale: 0.5, method: 'printwindow', processId: 45, now: guard.expires + 1 }).code, 'WCU_VISUAL_STALE');
  assert.equal(verifyPreDispatchVisual({
    guard,
    bytes: basePng,
    bounds: baseBounds,
    imageScale: 0.5,
    method: 'printwindow',
    processId: 45,
    backendKey: 'desktop:secondary',
    expectedBackendKey: 'local-windows',
  }).code, 'WCU_VISUAL_STALE');

  // Explicit opt-out switch skips verification deterministically.
  const skipped = verifyPreDispatchVisual({
    guard,
    bytes: changedButtonPng,
    bounds: baseBounds,
    imageScale: 0.5,
    verify: false,
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-vision-models-'));
try {
  await testFiveFileHashesAndLicenses(root);
  await testCpuCudaFallbackAndCropValidation();
  await testGlyphsAndAuditContract();
  await testVisionCheckAndPreDispatch(root);
  console.log(JSON.stringify({
    passed: true,
    suite: 'm2-vision-models-and-check',
    fiveFileSha256: true,
    cpuCudaFallback: true,
    glyphAndLicenseAudit: true,
    visionCheckProbeAndHandler: true,
    preDispatchVerification: true,
  }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
