import type { ImageGenerationJob } from "./imageJobs";

export type ImageWorkerHealth = {
  ready: boolean;
  workerId: string;
  modelId: string;
  profileId: string;
  gpuName: string;
  profile?: { look?: string; layout?: string };
  driveMounted?: boolean;
  message?: string;
};

export type ImageWorkerJob = {
  status: "queued" | "running" | "completed" | "failed";
  progress: number;
  error?: string;
  profileId?: string;
  actualRenderWidth?: number | null;
  actualRenderHeight?: number | null;
  qualityFallback?: boolean;
};

export function normalizeImageEndpoint(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); }
  catch { throw new Error("Paste the HTTPS Cloudflare Quick Tunnel URL from a running GridSplit image notebook."); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !host.endsWith(".trycloudflare.com")
    || host === "api.trycloudflare.com" || url.port || host.length <= ".trycloudflare.com".length || (url.pathname !== "" && url.pathname !== "/")
    || url.search || url.hash || url.username || url.password) {
    throw new Error("Use a root HTTPS *.trycloudflare.com URL printed by the image notebook.");
  }
  return url.origin;
}

async function proxyRequest(endpoint: string, path: string, method: "GET" | "POST", payload?: unknown, signal?: AbortSignal): Promise<Response> {
  const normalizedEndpoint = normalizeImageEndpoint(endpoint);
  if (method === "GET") {
    const query = new URLSearchParams({ endpoint: normalizedEndpoint, path });
    return fetch(`/api/image-proxy?${query.toString()}`, { method, cache: "no-store", signal });
  }
  return fetch("/api/image-proxy", {
    method,
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: normalizedEndpoint, path, payload: payload ?? {} }),
    signal,
  });
}

async function responseError(response: Response): Promise<Error> {
  const text = await response.text().catch(() => "");
  try {
    const value = JSON.parse(text) as { detail?: unknown; error?: unknown };
    const message = typeof value.detail === "string" ? value.detail : typeof value.error === "string" ? value.error : "";
    if (message) return new Error(message);
  } catch { /* Return a short, readable response below. */ }
  return new Error(text.slice(0, 300) || `Image worker request failed (${response.status}).`);
}

async function jsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw await responseError(response);
  const value: unknown = await response.json().catch(() => null);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The Colab image worker returned an invalid response.");
  return value as T;
}

export async function checkImageWorker(endpoint: string): Promise<ImageWorkerHealth> {
  const response = await proxyRequest(endpoint, "/v1/images/health", "GET", undefined, AbortSignal.timeout(20_000));
  const health = await jsonResponse<ImageWorkerHealth>(response);
  if (health.ready !== true || !health.workerId || !health.modelId || !health.profileId) {
    throw new Error(health.message || "This tunnel is reachable, but the image model is not ready.");
  }
  return health;
}

export async function submitImageJob(endpoint: string, job: ImageGenerationJob, workerId: string): Promise<ImageWorkerJob> {
  const response = await proxyRequest(endpoint, "/v1/images/jobs", "POST", {
    jobId: job.id,
    workerId,
    prompt: job.prompt,
    styleGuide: job.styleGuide,
    negativePrompt: job.negativePrompt,
    width: job.width,
    height: job.height,
    steps: job.steps,
    guidanceScale: job.guidanceScale,
    seed: job.seed,
  }, AbortSignal.timeout(20_000));
  return jsonResponse<ImageWorkerJob>(response);
}

export async function readImageJob(endpoint: string, jobId: string): Promise<ImageWorkerJob> {
  const path = "/v1/images/jobs/" + encodeURIComponent(jobId);
  const response = await proxyRequest(endpoint, path, "GET", undefined, AbortSignal.timeout(20_000));
  return jsonResponse<ImageWorkerJob>(response);
}

export async function downloadGeneratedImage(endpoint: string, jobId: string, expected: Pick<ImageGenerationJob, "width" | "height">): Promise<Blob> {
  const path = "/v1/images/jobs/" + encodeURIComponent(jobId) + "/image";
  const response = await proxyRequest(endpoint, path, "GET", undefined, AbortSignal.timeout(30_000));
  if (!response.ok) throw await responseError(response);
  const mimeType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mimeType !== "image/png") throw new Error("The Colab worker did not return a PNG image.");
  const image = await response.blob();
  if (image.size < 33 || image.size > 30 * 1024 * 1024) throw new Error("The generated PNG is empty or exceeds the 30 MB safety limit.");
  const header = await image.slice(0, 24).arrayBuffer();
  const signature = new Uint8Array(header, 0, 8);
  const ihdr = new DataView(header);
  if (signature.join(",") !== "137,80,78,71,13,10,26,10"
      || ihdr.getUint32(8) !== 13 || ihdr.getUint32(12) !== 0x49484452) {
    throw new Error("The worker returned an invalid PNG header.");
  }
  if (ihdr.getUint32(16) !== expected.width || ihdr.getUint32(20) !== expected.height) {
    throw new Error(`The worker PNG dimensions do not match ${expected.width} × ${expected.height}.`);
  }
  if (typeof createImageBitmap === "function") {
    try {
      const decoded = await createImageBitmap(image);
      decoded.close();
    } catch {
      throw new Error("The worker returned a PNG the browser could not decode.");
    }
  }
  return image;
}

type DriveImageUploadResult = {
  status: "uploading" | "completed" | "already-exists";
  fileName: string;
  nextChunk: number;
};

const DRIVE_CHUNK_BYTES = 1_000_000;

function base64FromBytes(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + 0x8000))));
  }
  return btoa(parts.join(""));
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function uploadImageToDrive(
  endpoint: string,
  workerId: string,
  uploadId: string,
  folderName: string,
  fileName: string,
  image: Blob,
  onProgress?: (sentChunks: number, totalChunks: number) => void,
): Promise<{ fileName: string; alreadyExists: boolean }> {
  if (image.type && image.type !== "image/png") throw new Error("Only completed PNG images can be saved to Google Drive.");
  if (image.size < 8 || image.size > 30 * 1024 * 1024) throw new Error("This PNG is empty or larger than the 30 MB Drive export limit.");
  const bytes = new Uint8Array(await image.arrayBuffer());
  const totalChunks = Math.ceil(bytes.byteLength / DRIVE_CHUNK_BYTES);
  const sha256 = await sha256Bytes(bytes);
  let chunkIndex = 0;

  while (chunkIndex < totalChunks) {
    const start = chunkIndex * DRIVE_CHUNK_BYTES;
    const chunk = bytes.subarray(start, Math.min(bytes.byteLength, start + DRIVE_CHUNK_BYTES));
    const response = await proxyRequest(endpoint, "/v1/images/drive/uploads", "POST", {
      workerId,
      uploadId,
      folderName,
      fileName,
      sha256,
      totalBytes: bytes.byteLength,
      totalChunks,
      chunkIndex,
      chunkData: base64FromBytes(chunk),
    }, AbortSignal.timeout(40_000));
    const result = await jsonResponse<DriveImageUploadResult>(response);
    if (result.status === "completed" || result.status === "already-exists") {
      onProgress?.(totalChunks, totalChunks);
      return { fileName: result.fileName, alreadyExists: result.status === "already-exists" };
    }
    if (!Number.isSafeInteger(result.nextChunk) || result.nextChunk <= chunkIndex || result.nextChunk > totalChunks) {
      throw new Error("The Colab Drive exporter returned an invalid upload position.");
    }
    chunkIndex = result.nextChunk;
    onProgress?.(chunkIndex, totalChunks);
  }
  throw new Error("The Colab Drive export stopped before the PNG was saved.");
}
