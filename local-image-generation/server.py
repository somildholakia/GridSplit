"""Single-worker SDXL image API for GridSplit's user-run Colab Quick Tunnel."""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

import diffusers
import torch
from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline
from huggingface_hub import snapshot_download


HOST = "127.0.0.1"
PORT = 8766
MAX_BODY_BYTES = 64 * 1024
MAX_JOB_COUNT = 5000
MAX_PROMPT_LENGTH = 10_000
MAX_STYLE_LENGTH = 3_000
MAX_NEGATIVE_LENGTH = 3_000
MAX_OUTPUT_BYTES = 30 * 1024 * 1024
JOB_ID_RE = re.compile(r"^[a-f0-9]{64}$")
OUTPUT_DIR = Path("/content/gridsplit-image-worker").resolve()
MODEL_ID = os.environ.get("GRIDSPLIT_MODEL_ID", "stabilityai/stable-diffusion-xl-base-1.0").strip()
MODEL_REVISION = os.environ.get("GRIDSPLIT_MODEL_REVISION", "main").strip()
LORA_ID = os.environ.get("GRIDSPLIT_LORA_ID", "").strip()
LORA_REVISION = os.environ.get("GRIDSPLIT_LORA_REVISION", "main").strip()
LORA_SCALE = float(os.environ.get("GRIDSPLIT_LORA_SCALE", "0.8"))

WORKER_ID = uuid.uuid4().hex
JOBS: dict[str, dict[str, Any]] = {}
JOBS_LOCK = threading.RLock()
GENERATION_QUEUE: queue.Queue[str] = queue.Queue()
PIPELINE: StableDiffusionXLPipeline | None = None
PROFILE: dict[str, str] = {}
PROFILE_ID = ""
GPU_NAME = ""


def _load_pipeline() -> None:
    global PIPELINE, PROFILE, PROFILE_ID, GPU_NAME
    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA GPU is available. In Colab, choose Runtime → Change runtime type → T4 GPU.")
    GPU_NAME = torch.cuda.get_device_name(0)
    print("Downloading the configured model snapshot…", flush=True)
    model_path = Path(snapshot_download(repo_id=MODEL_ID, revision=MODEL_REVISION)).resolve()
    print("Loading SDXL in FP16 on", GPU_NAME, flush=True)
    pipeline = StableDiffusionXLPipeline.from_pretrained(
        str(model_path), variant="fp16", torch_dtype=torch.float16, use_safetensors=True,
    )
    pipeline.scheduler = EulerAncestralDiscreteScheduler.from_config(pipeline.scheduler.config)
    pipeline.enable_vae_slicing()
    pipeline.enable_vae_tiling()

    lora_revision = "none"
    if LORA_ID:
        print("Downloading the configured style LoRA…", flush=True)
        lora_path = Path(snapshot_download(repo_id=LORA_ID, revision=LORA_REVISION)).resolve()
        lora_revision = lora_path.name
        pipeline.load_lora_weights(str(lora_path), adapter_name="gridsplit-style")
        pipeline.set_adapters(["gridsplit-style"], adapter_weights=[LORA_SCALE])

    pipeline.to("cuda")
    PIPELINE = pipeline
    PROFILE = {
        "modelId": MODEL_ID,
        "modelRevision": model_path.name,
        "loraId": LORA_ID or "none",
        "loraRevision": lora_revision,
        "loraScale": str(LORA_SCALE if LORA_ID else 0),
        "scheduler": "EulerAncestralDiscreteScheduler",
        "precision": "float16",
        "gpuName": GPU_NAME,
        "diffusersVersion": diffusers.__version__,
        "torchVersion": torch.__version__,
    }
    PROFILE_ID = hashlib.sha256(json.dumps(PROFILE, sort_keys=True).encode("utf-8")).hexdigest()
    print("Image model ready. Profile:", json.dumps(PROFILE, sort_keys=True), flush=True)


def _job_response(job: dict[str, Any]) -> dict[str, Any]:
    return {
        "jobId": job["id"],
        "status": job["status"],
        "progress": job["progress"],
        "error": job.get("error"),
        "profileId": PROFILE_ID,
    }


def _image_worker() -> None:
    while True:
        job_id = GENERATION_QUEUE.get()
        try:
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job or job["status"] != "queued":
                    continue
                job["status"] = "running"
                job["startedAt"] = time.time()
            try:
                pipeline = PIPELINE
                if pipeline is None:
                    raise RuntimeError("The image model has not finished loading.")

                def report_progress(_pipeline, step_index: int, _timestep, callback_kwargs: dict[str, Any]):
                    with JOBS_LOCK:
                        current = JOBS.get(job_id)
                        if current and current["status"] == "running":
                            current["progress"] = min(99, round((step_index + 1) * 100 / job["steps"]))
                    return callback_kwargs

                prompt = ", ".join(part for part in (job["styleGuide"], job["prompt"]) if part)
                generator = torch.Generator(device="cuda").manual_seed(job["seed"])
                with torch.inference_mode():
                    result = pipeline(
                        prompt=prompt,
                        negative_prompt=job["negativePrompt"],
                        width=job["width"],
                        height=job["height"],
                        num_inference_steps=job["steps"],
                        guidance_scale=job["guidanceScale"],
                        generator=generator,
                        callback_on_step_end=report_progress,
                    )
                image = result.images[0]
                output_path = OUTPUT_DIR / (job_id + ".png")
                temporary_path = output_path.with_suffix(".tmp")
                image.save(temporary_path, format="PNG", optimize=True)
                size_bytes = temporary_path.stat().st_size
                if size_bytes <= 0 or size_bytes > MAX_OUTPUT_BYTES:
                    temporary_path.unlink(missing_ok=True)
                    raise RuntimeError("The generated PNG is empty or larger than 30 MB.")
                temporary_path.replace(output_path)
                with JOBS_LOCK:
                    current = JOBS.get(job_id)
                    if current:
                        current.update({"status": "completed", "progress": 100, "path": str(output_path),
                                        "bytes": size_bytes, "width": image.width, "height": image.height,
                                        "completedAt": time.time()})
                try:
                    del result, image, generator
                    torch.cuda.empty_cache()
                    _prune_jobs()
                except Exception:
                    pass
            except Exception as exc:  # The status endpoint exposes a concise retryable error.
                with JOBS_LOCK:
                    current = JOBS.get(job_id)
                    if current:
                        current.update({"status": "failed", "progress": 0, "error": str(exc)[:1000]})
                torch.cuda.empty_cache()
        finally:
            GENERATION_QUEUE.task_done()


def _prune_jobs() -> None:
    cutoff = time.time() - 6 * 60 * 60
    with JOBS_LOCK:
        completed = sorted((job for job in JOBS.values() if job["status"] == "completed" and job.get("path")),
                           key=lambda job: job.get("completedAt", 0))
        expired = [job for job in completed if job.get("completedAt", 0) < cutoff]
        for job in expired + completed[:-100]:
            path = job.get("path")
            if path:
                Path(path).unlink(missing_ok=True)
                job["path"] = None
                job["outputExpired"] = True


def _parse_job(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("Image job must be a JSON object.")
    job_id = payload.get("jobId")
    if not isinstance(job_id, str) or not JOB_ID_RE.fullmatch(job_id):
        raise ValueError("Image job ID must be a lowercase SHA-256 fingerprint.")
    prompt = payload.get("prompt")
    style_guide = payload.get("styleGuide", "")
    negative_prompt = payload.get("negativePrompt", "")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT_LENGTH:
        raise ValueError("Prompt must contain 1 to 10,000 characters.")
    if not isinstance(style_guide, str) or len(style_guide) > MAX_STYLE_LENGTH:
        raise ValueError("Style guide must be text no longer than 3,000 characters.")
    if not isinstance(negative_prompt, str) or len(negative_prompt) > MAX_NEGATIVE_LENGTH:
        raise ValueError("Negative prompt must be text no longer than 3,000 characters.")

    width, height = payload.get("width"), payload.get("height")
    steps, seed = payload.get("steps"), payload.get("seed")
    guidance = payload.get("guidanceScale")
    if type(width) is not int or type(height) is not int or not (512 <= width <= 1536 and 512 <= height <= 1536):
        raise ValueError("Width and height must be whole numbers between 512 and 1536.")
    if width % 64 or height % 64 or width * height > 1_572_864:
        raise ValueError("Width and height must be multiples of 64 and stay within the supported pixel limit.")
    if type(steps) is not int or not 12 <= steps <= 60:
        raise ValueError("Steps must be a whole number between 12 and 60.")
    if type(seed) is not int or not 0 <= seed <= 2_147_483_647:
        raise ValueError("Seed must be a whole number between 0 and 2,147,483,647.")
    if type(guidance) not in (int, float) or not (1 <= guidance <= 15):
        raise ValueError("Guidance scale must be between 1 and 15.")
    return {
        "id": job_id,
        "prompt": prompt.strip(),
        "styleGuide": style_guide.strip(),
        "negativePrompt": negative_prompt.strip(),
        "width": width,
        "height": height,
        "steps": steps,
        "guidanceScale": float(guidance),
        "seed": seed,
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "GridSplitImageWorker/1"

    def log_message(self, _format: str, *_args: Any) -> None:
        return

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> Any:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ValueError("Invalid Content-Length header.")
        if length <= 0 or length > MAX_BODY_BYTES:
            raise ValueError("Image job request must be smaller than 64 KB.")
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ValueError("Request body must be valid UTF-8 JSON.")

    def _host_allowed(self) -> bool:
        host = self.headers.get("Host", "").split(":", 1)[0].strip("[]").lower()
        return host in ("127.0.0.1", "localhost") or host.endswith(".trycloudflare.com")

    def do_GET(self) -> None:  # noqa: N802
        if not self._host_allowed():
            return self._send_json(403, {"error": "Unexpected Host header."})
        path = urlparse(self.path).path
        if path == "/v1/images/health":
            return self._send_json(200, {
                "ready": PIPELINE is not None,
                "service": "GridSplit Image Generation",
                "workerId": WORKER_ID,
                "modelId": MODEL_ID,
                "profileId": PROFILE_ID,
                "profile": PROFILE,
                "gpuName": GPU_NAME,
                "queued": GENERATION_QUEUE.qsize(),
            })
        match = re.fullmatch(r"/v1/images/jobs/([a-f0-9]{64})(/image)?", path)
        if not match:
            return self._send_json(404, {"error": "Unknown image worker endpoint."})
        job_id, wants_image = match.groups()
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if not job:
                return self._send_json(404, {"error": "This worker has no record of that job."})
            job_snapshot = dict(job)
        if wants_image:
            if job_snapshot["status"] != "completed":
                return self._send_json(409, {"error": "This image is not ready yet."})
            if not job_snapshot.get("path"):
                return self._send_json(410, {"error": "The Colab output file expired after download. The completed job was not regenerated."})
            output = Path(job_snapshot["path"])
            try:
                size = output.stat().st_size
                if size <= 0 or size > MAX_OUTPUT_BYTES:
                    raise OSError("invalid output size")
                with output.open("rb") as image_file:
                    body = image_file.read(MAX_OUTPUT_BYTES + 1)
                if len(body) != size or len(body) > MAX_OUTPUT_BYTES:
                    raise OSError("invalid output file")
            except OSError:
                return self._send_json(410, {"error": "The Colab output file is no longer available. This job was not regenerated."})
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-GridSplit-Job-Id", job_id)
            self.end_headers()
            self.wfile.write(body)
            return
        return self._send_json(200, _job_response(job_snapshot))

    def do_POST(self) -> None:  # noqa: N802
        if not self._host_allowed():
            return self._send_json(403, {"error": "Unexpected Host header."})
        if urlparse(self.path).path != "/v1/images/jobs":
            return self._send_json(404, {"error": "Unknown image worker endpoint."})
        try:
            payload = self._read_json()
            job = _parse_job(payload)
            submitted_worker = payload.get("workerId")
            if submitted_worker != WORKER_ID:
                raise ValueError("The connected worker changed. Recheck this tunnel before assigning jobs.")
            fingerprint = hashlib.sha256(json.dumps(job, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
            with JOBS_LOCK:
                existing = JOBS.get(job["id"])
                if existing:
                    if existing["fingerprint"] != fingerprint:
                        return self._send_json(409, {"error": "This job ID is already bound to a different image request."})
                    if existing["status"] == "failed":
                        existing.update(job)
                        existing.update({"status": "queued", "progress": 0, "error": None,
                                         "createdAt": time.time(), "completedAt": None})
                        GENERATION_QUEUE.put(job["id"])
                    return self._send_json(200, _job_response(existing))
                if len(JOBS) >= MAX_JOB_COUNT:
                    _prune_jobs()
                    if len(JOBS) >= MAX_JOB_COUNT:
                        return self._send_json(429, {"error": "This worker has reached its 5,000-job session limit. Start a fresh Colab runtime."})
                job.update({"status": "queued", "progress": 0, "createdAt": time.time(), "fingerprint": fingerprint})
                JOBS[job["id"]] = job
                GENERATION_QUEUE.put(job["id"])
            return self._send_json(202, _job_response(job))
        except ValueError as exc:
            return self._send_json(400, {"error": str(exc)})
        except Exception:
            return self._send_json(500, {"error": "The image job could not be queued."})


def main() -> None:
    if not 0 <= LORA_SCALE <= 2:
        raise ValueError("GRIDSPLIT_LORA_SCALE must be between 0 and 2.")
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    _load_pipeline()
    threading.Thread(target=_image_worker, name="gridsplit-image-worker", daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"GridSplit image API listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever(poll_interval=0.5)


if __name__ == "__main__":
    main()
