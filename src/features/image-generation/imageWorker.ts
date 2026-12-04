import type { ImageGenerationJob } from "./imageJobs";

export type ImageWorkerHealth = {
  ready: boolean;
  workerId: string;
  modelId: string;
  profileId: string;
  gpuName: string;
  message?: string;
};

export type ImageWorkerJob = {
  status: "queued" | "running" | "completed" | "failed";
  progress: number;
  error?: string;
  profileId?: string;
};

export function normalizeImageEndpoint(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); }
  catch { throw new Error("Paste the HTTPS Cloudflare Quick Tunnel URL from a running GridSplit image notebook."); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !host.endsWith(".trycloudflare.com")
    || host.length <= ".trycloudflare.com".length || (url.pathname !== "" && url.pathname !== "/")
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

export async function downloadGeneratedImage(endpoint: string, jobId: string): Promise<Blob> {
  const path = "/v1/images/jobs/" + encodeURIComponent(jobId) + "/image";
  const response = await proxyRequest(endpoint, path, "GET", undefined, AbortSignal.timeout(30_000));
  if (!response.ok) throw await responseError(response);
  const mimeType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mimeType !== "image/png") throw new Error("The Colab worker did not return a PNG image.");
  const image = await response.blob();
  if (image.size < 16 || image.size > 30 * 1024 * 1024) throw new Error("The generated PNG is empty or exceeds the 30 MB safety limit.");
  const signature = new Uint8Array(await image.slice(0, 8).arrayBuffer());
  if (signature.join(",") !== "137,80,78,71,13,10,26,10") throw new Error("The Colab worker returned invalid PNG bytes.");
  return image;
}
