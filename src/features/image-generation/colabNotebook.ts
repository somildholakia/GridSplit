import serverSource from "../../../local-image-generation/server.py?raw";

const installCell = [
  "# Use a GPU runtime before running: Runtime → Change runtime type → T4 GPU\n",
  "!pip -q install diffusers transformers accelerate safetensors huggingface_hub\n",
  "!nvidia-smi\n",
];

const driveMountCell = [
  "# Optional: run this cell if you want to export finished PNGs from GridSplit to Google Drive.\n",
  "from google.colab import drive\n",
  "drive.mount('/content/drive')\n",
  "print('Google Drive is mounted. In GridSplit, choose a folder inside My Drive when exporting.')\n",
];

function serverCell(): string[] {
  const source = String.raw`#@title Start generic image worker (eligible runtime only)
ENABLE_EXTERNAL_WORKER = False #@param {type:"boolean"}
if not ENABLE_EXTERNAL_WORKER:
    raise RuntimeError("External worker is disabled. Enable it only on a runtime that permits external UI use.")
import json
import os
import platform
import re
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

# Optional style LoRA. Set the same values in every Colab session in this batch.
os.environ.setdefault("GRIDSPLIT_MODEL_ID", "stabilityai/stable-diffusion-xl-base-1.0")
os.environ.setdefault("GRIDSPLIT_MODEL_REVISION", "main")
os.environ.setdefault("GRIDSPLIT_LORA_ID", "")
os.environ.setdefault("GRIDSPLIT_LORA_REVISION", "main")
os.environ.setdefault("GRIDSPLIT_LORA_SCALE", "0.8")
PORT = 8766
SERVER_PATH = Path("/content/gridsplit-image-server.py")
SERVER_PATH.write_text(${JSON.stringify(serverSource)}, encoding="utf-8")

SERVER_LOG = []
def read_server_output():
    for line in iter(SERVER_PROCESS.stdout.readline, ""):
        SERVER_LOG.append(line.rstrip())
        print(line, end="", flush=True)
SERVER_PROCESS = subprocess.Popen([sys.executable, str(SERVER_PATH)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
threading.Thread(target=read_server_output, daemon=True).start()

print("Loading the SDXL model. This can take several minutes on a fresh Colab runtime.", flush=True)
for attempt in range(900):
    if SERVER_PROCESS.poll() is not None:
        raise RuntimeError("The image server stopped during startup:\n" + "\n".join(SERVER_LOG[-60:]))
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/v1/images/health", timeout=2) as response:
            health = json.loads(response.read().decode("utf-8"))
        if health.get("ready") is True:
            break
    except Exception:
        pass
    time.sleep(1)
else:
    SERVER_PROCESS.terminate()
    raise RuntimeError("The image server did not become ready within 15 minutes. Check the model download and GPU runtime.")

architecture = platform.machine().lower()
cloudflared_arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(architecture)
if not cloudflared_arch:
    raise RuntimeError("Unsupported Colab CPU architecture: " + architecture)
cloudflared_path = Path("/usr/local/bin/cloudflared")
cloudflared_url = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-" + cloudflared_arch
urllib.request.urlretrieve(cloudflared_url, str(cloudflared_path))
os.chmod(cloudflared_path, 0o755)
TUNNEL_PROCESS = subprocess.Popen([str(cloudflared_path), "tunnel", "--url", f"http://127.0.0.1:{PORT}", "--no-autoupdate"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
TUNNEL_STATE = {"url": None, "last": []}
def read_tunnel_output():
    for line in iter(TUNNEL_PROCESS.stdout.readline, ""):
        TUNNEL_STATE["last"].append(line.rstrip())
        TUNNEL_STATE["last"] = TUNNEL_STATE["last"][-20:]
        match = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line, re.I)
        if match and not TUNNEL_STATE["url"]:
            TUNNEL_STATE["url"] = match.group(0)
threading.Thread(target=read_tunnel_output, daemon=True).start()
for _ in range(120):
    if TUNNEL_STATE["url"]:
        break
    if TUNNEL_PROCESS.poll() is not None:
        SERVER_PROCESS.terminate()
        raise RuntimeError("Cloudflare Quick Tunnel stopped:\n" + "\n".join(TUNNEL_STATE["last"]))
    time.sleep(1)
if not TUNNEL_STATE["url"]:
    TUNNEL_PROCESS.terminate()
    SERVER_PROCESS.terminate()
    raise RuntimeError("Cloudflare Quick Tunnel did not provide a URL. Check the Colab internet connection.")
print("\nGridSplit Image Tunnel:", TUNNEL_STATE["url"], flush=True)
print("Worker:", health.get("workerId"), "· GPU:", health.get("gpuName"), flush=True)
print("Model:", health.get("modelId"), "· profile:", health.get("profileId"), flush=True)
print("Keep this Colab runtime active while GridSplit generates images.", flush=True)
try:
    while SERVER_PROCESS.poll() is None and TUNNEL_PROCESS.poll() is None:
        time.sleep(5)
except KeyboardInterrupt:
    print("Stopping the GridSplit image tunnel and worker…", flush=True)
finally:
    if TUNNEL_PROCESS.poll() is None:
        TUNNEL_PROCESS.terminate()
    if SERVER_PROCESS.poll() is None:
        SERVER_PROCESS.terminate()
`;
  return source.split("\n").map((line) => line + "\n");
}

export function createImageGenerationNotebook(): Blob {
  const notebook = {
    cells: [
      {
        cell_type: "markdown",
        metadata: {},
        source: [
          "# GridSplit Image Generation · Colab GPU\n",
          "\n",
          "Use a runtime that permits external web UI use. Free managed Colab without available compute units is not eligible. All sessions for one batch must use the same model, revision, optional LoRA and GPU profile. The GridSplit page checks the reported profile before it starts distributing jobs.\n",
          "\n",
          "The generated PNG files are returned to GridSplit and saved in the browser's local image library. Colab runtimes are temporary; keep the final cell running until the batch finishes. Run the optional Google Drive cell before starting the worker if you want GridSplit to export images into a folder in that account's My Drive."
        ],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: installCell,
      },
      {
        cell_type: "markdown",
        metadata: {},
        source: [
          "## Optional: connect Google Drive\n",
          "\n",
          "Run the next cell and approve Colab's Google Drive prompt only when you want to save completed images directly into this account's My Drive. You can skip it for image generation without Drive export."
        ],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: driveMountCell,
      },
      {
        cell_type: "markdown",
        metadata: {},
        source: [
          "## Start the worker and tunnel\n",
          "\n",
          "For a consistent batch, leave the model and LoRA settings identical in every copy of this notebook. To use a style LoRA, edit `GRIDSPLIT_LORA_ID` below before running this cell."
        ],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: serverCell(),
      },
    ],
    metadata: {
      colab: { name: "GridSplit_Image_Generation_Colab.ipynb", provenance: [] },
      kernelspec: { display_name: "Python 3", name: "python3" },
      language_info: { name: "python" },
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
  return new Blob([JSON.stringify(notebook, null, 2)], { type: "application/x-ipynb+json" });
}

export function downloadImageGenerationNotebook(): void {
  const url = URL.createObjectURL(createImageGenerationNotebook());
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "GridSplit_Image_Generation_Colab.ipynb";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}
