import { useEffect, useMemo, useRef, useState } from "react";
import JSZip from "jszip";
import { AlertCircle, Check, CircleAlert, CircleCheck, Download, FileJson, Images, LoaderCircle, Pause, Play, Plus, RefreshCw, Server, ShieldCheck, Trash2, Upload, Wifi, X } from "lucide-react";
import type { StudioProject } from "../../lib/projectStore";
import { createImageJobs, IMAGE_BATCH_EXAMPLE, MAX_IMAGE_JOBS, parseImageBatchJson, type ImageGenerationJob } from "./imageJobs";
import { addImageJobs, deleteImageJob, listImageJobs, updateImageJob } from "./imageGenerationStore";
import { checkImageWorker, downloadGeneratedImage, readImageJob, submitImageJob, type ImageWorkerHealth } from "./imageWorker";
import { downloadImageGenerationNotebook } from "./colabNotebook";
import "./image-generation.css";

type Tunnel = { id: string; url: string; label: string; health?: ImageWorkerHealth; checking?: boolean; error?: string };
type Props = {
  projects: StudioProject[];
  onAddToProject: (projectId: string, job: ImageGenerationJob) => Promise<void>;
};

const TUNNELS_KEY = "gridsplit.image-generation.tunnels.v1";
const delay = (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));
const localTime = () => new Date().toISOString();

function readSavedTunnels(): Tunnel[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(TUNNELS_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.flatMap((item): Tunnel[] => item && typeof item === "object"
      && typeof item.url === "string" && typeof item.id === "string" && typeof item.label === "string"
      ? [{ id: item.id, url: item.url, label: item.label }] : []);
  } catch { return []; }
}

function filenameFor(job: ImageGenerationJob, index: number): string {
  const safe = job.inputId.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "image";
  return `${String(index + 1).padStart(4, "0")}-${safe}.png`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export default function ImageGenerationStudio({ projects, onAddToProject }: Props) {
  const [jobs, setJobs] = useState<ImageGenerationJob[]>([]);
  const [tunnels, setTunnels] = useState<Tunnel[]>(readSavedTunnels);
  const [jsonText, setJsonText] = useState("");
  const [tunnelDraft, setTunnelDraft] = useState("");
  const [targetProjectId, setTargetProjectId] = useState("");
  const [notice, setNotice] = useState("");
  const [isChecking, setIsChecking] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isAdding, setIsAdding] = useState<string | null>(null);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const stopAfterCurrentRef = useRef(false);
  const runningRef = useRef(false);

  useEffect(() => {
    let active = true;
    void listImageJobs().then(async (stored) => {
      const recover = async () => {
        const recovered = stored.map((job) => job.status === "running"
          ? { ...job, status: "uncertain" as const, error: "GridSplit reopened while this job was assigned. Check its original worker before retrying." }
          : job);
        for (let index = 0; index < recovered.length; index += 1) {
          if (recovered[index].status !== stored[index].status) {
            recovered[index] = { ...recovered[index], updatedAt: localTime() };
            await updateImageJob(recovered[index]);
          }
        }
        if (active) setJobs(recovered);
      };
      if (navigator.locks) {
        await navigator.locks.request("gridsplit-image-generation-runner", { ifAvailable: true }, async (lock) => {
          if (lock) await recover();
          else if (active) setJobs(stored);
        });
      } else await recover();
    }).catch((error: unknown) => {
      if (active) setNotice(error instanceof Error ? error.message : "Could not read the local image library.");
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(TUNNELS_KEY, JSON.stringify(tunnels.map(({ id, url, label }) => ({ id, url, label })))); }
    catch { /* The worker list is small and remains available for this tab. */ }
  }, [tunnels]);

  useEffect(() => {
    let active = true;
    const urls: Record<string, string> = {};
    for (const job of jobs) if (job.status === "completed" && job.image) urls[job.id] = URL.createObjectURL(job.image);
    if (active) setImageUrls(urls);
    return () => { active = false; Object.values(urls).forEach(URL.revokeObjectURL); };
  }, [jobs]);

  const activeProjects = useMemo(() => projects.filter((project) => !project.archived), [projects]);
  const completed = useMemo(() => jobs.filter((job) => job.status === "completed" && job.image), [jobs]);
  const queued = jobs.filter((job) => job.status === "queued");
  const readyTunnels = tunnels.filter((tunnel) => tunnel.health?.ready && !tunnel.error);
  const profileIds = new Set(readyTunnels.map((tunnel) => tunnel.health?.profileId).filter(Boolean));
  const duplicateWorkerIds = new Set(readyTunnels.map((tunnel) => tunnel.health?.workerId)
    .filter((workerId, index, all) => Boolean(workerId) && all.indexOf(workerId) !== index));
  const consistentWorkers = profileIds.size === 1 && duplicateWorkerIds.size === 0
    ? readyTunnels : [];
  const profilesMatch = profileIds.size <= 1;
  const statusCounts = jobs.reduce<Record<string, number>>((counts, job) => {
    counts[job.status] = (counts[job.status] ?? 0) + 1;
    return counts;
  }, {});

  const persistJob = async (job: ImageGenerationJob) => {
    const next = { ...job, updatedAt: localTime() };
    await updateImageJob(next);
    setJobs((current) => current.map((item) => item.id === next.id ? next : item));
    return next;
  };

  const enqueueJsonBatch = async (source: string) => {
    setNotice("");
    try {
      const parsed = parseImageBatchJson(source);
      const generated = await createImageJobs(parsed);
      const inserted = await addImageJobs(generated);
      const currentJobs = await listImageJobs();
      setJobs(currentJobs);
      return { inserted, total: generated.length, jobs: currentJobs };
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not add the image JSON to the queue.");
      return null;
    }
  };

  const addJsonToQueue = async (source = jsonText) => {
    const result = await enqueueJsonBatch(source);
    if (!result) return;
    const skipped = result.total - result.inserted;
    setNotice(`${result.inserted} unique image${result.inserted === 1 ? "" : "s"} added to the queue${skipped ? `; ${skipped} duplicate request${skipped === 1 ? "" : "s"} skipped` : ""}.`);
  };

  const generateJsonBatch = async () => {
    if (runningRef.current) return;
    const result = await enqueueJsonBatch(jsonText);
    if (!result) return;
    const pendingCount = result.jobs.filter((job) => job.status === "queued").length;
    if (!pendingCount) {
      setNotice(`No queued images remain. ${result.total - result.inserted} duplicate or already processed request${result.total - result.inserted === 1 ? "" : "s"} skipped.`);
      return;
    }
    if (!consistentWorkers.length || !profilesMatch) {
      setNotice(`${pendingCount} image${pendingCount === 1 ? "" : "s"} queued. Check matching Colab workers, then choose Start all.`);
      return;
    }
    setNotice(`Starting ${pendingCount} queued image${pendingCount === 1 ? "" : "s"} across ${consistentWorkers.length} Colab worker${consistentWorkers.length === 1 ? "" : "s"}…`);
    await startBatch(true);
  };

  const addTunnelLines = () => {
    const entries = tunnelDraft.split(/[\n,\s]+/).map((value) => value.trim()).filter(Boolean);
    if (!entries.length) { setNotice("Paste one or more Colab Quick Tunnel URLs first."); return; }
    const existing = new Set(tunnels.map((tunnel) => tunnel.url.toLowerCase()));
    const accepted: Tunnel[] = [];
    const rejected: string[] = [];
    for (const entry of entries) {
      try {
        const url = new URL(entry);
        const host = url.hostname.toLowerCase();
        if (url.protocol !== "https:" || !host.endsWith(".trycloudflare.com")
          || host.length <= ".trycloudflare.com".length || url.pathname !== "/" || url.search || url.hash
          || url.username || url.password) throw new Error("Use a root HTTPS Cloudflare Quick Tunnel URL.");
        const normalized = url.origin;
        if (existing.has(normalized.toLowerCase())) continue;
        existing.add(normalized.toLowerCase());
        accepted.push({ id: crypto.randomUUID(), url: normalized, label: `Colab ${tunnels.length + accepted.length + 1}` });
      } catch (error) { rejected.push(`${entry}: ${error instanceof Error ? error.message : "invalid URL"}`); }
    }
    if (accepted.length) setTunnels((current) => [...current, ...accepted]);
    setTunnelDraft("");
    setNotice(`${accepted.length} worker${accepted.length === 1 ? "" : "s"} added${rejected.length ? `; ${rejected.length} URL${rejected.length === 1 ? "" : "s"} rejected` : ""}. ${rejected.slice(0, 2).join(" · ")}`);
  };

  const checkWorkers = async () => {
    if (!tunnels.length) { setNotice("Add one or more Colab image tunnel URLs first."); return; }
    setIsChecking(true);
    setNotice("Checking all Colab image workers and comparing their model profiles…");
    setTunnels((current) => current.map((tunnel) => ({ ...tunnel, checking: true, error: undefined })));
    const checked = await Promise.all(tunnels.map(async (tunnel) => {
      try {
        const health = await checkImageWorker(tunnel.url);
        return { ...tunnel, health, checking: false, error: undefined };
      } catch (error) {
        return { ...tunnel, health: undefined, checking: false, error: error instanceof Error ? error.message : "Worker check failed." };
      }
    }));
    const seen = new Set<string>();
    const unique = checked.map((tunnel) => {
      const workerId = tunnel.health?.workerId;
      if (workerId && seen.has(workerId)) return { ...tunnel, error: "This URL points to a worker already listed above." };
      if (workerId) seen.add(workerId);
      return tunnel;
    });
    setTunnels(unique);
    setIsChecking(false);
    const healthy = unique.filter((tunnel) => tunnel.health?.ready && !tunnel.error);
    const profiles = new Set(healthy.map((tunnel) => tunnel.health?.profileId));
    setNotice(healthy.length
      ? `${healthy.length} worker${healthy.length === 1 ? "" : "s"} ready${profiles.size > 1 ? "; model profiles differ, so batch generation is paused until they match" : "; model and runtime profiles match"}.`
      : "No ready image workers found. Keep the Colab notebook running and check the tunnel URLs.");
  };

  const pollJob = async (job: ImageGenerationJob, tunnel: Tunnel): Promise<void> => {
    if (!tunnel.health) throw new Error("Reconnect the original Colab tunnel before checking this image job.");
    let remote = await readImageJob(tunnel.url, job.id);
    if (remote.profileId && remote.profileId !== tunnel.health.profileId) {
      throw new Error("The worker model profile changed. No new image was submitted.");
    }
    while (remote.status === "queued" || remote.status === "running") {
      await persistJob({ ...job, status: "running", progress: remote.progress, workerId: tunnel.health.workerId,
        workerEndpoint: tunnel.url, workerLabel: tunnel.label, error: undefined });
      await delay(1400);
      remote = await readImageJob(tunnel.url, job.id);
    }
    if (remote.status === "failed") {
      await persistJob({ ...job, status: "failed", progress: 0, workerId: tunnel.health.workerId,
        workerEndpoint: tunnel.url, workerLabel: tunnel.label, error: remote.error || "Image generation failed on Colab." });
      return;
    }
    if (remote.status !== "completed") throw new Error("The original Colab worker returned an unknown job status.");
    const image = await downloadGeneratedImage(tunnel.url, job.id);
    await persistJob({ ...job, image, status: "completed", progress: 100, workerId: tunnel.health.workerId,
      workerEndpoint: tunnel.url, workerLabel: tunnel.label, imageBytes: image.size, imageMimeType: image.type || "image/png", error: undefined });
  };

  const runOne = async (job: ImageGenerationJob, tunnel: Tunnel) => {
    const workerId = tunnel.health?.workerId;
    if (!workerId) return;
    const assigned = await persistJob({ ...job, status: "running", progress: 0, workerId,
      workerEndpoint: tunnel.url, workerLabel: tunnel.label, error: undefined });
    try {
      const accepted = await submitImageJob(tunnel.url, assigned, workerId);
      if (accepted.profileId && accepted.profileId !== tunnel.health?.profileId) {
        await persistJob({ ...assigned, status: "uncertain", error: "Worker profile changed after connection check. Check the original worker before retrying." });
        return;
      }
      await pollJob(assigned, tunnel);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The Colab worker stopped responding.";
      await persistJob({ ...assigned, status: "uncertain", error: `${message} Check this same worker before retrying; GridSplit will not assign this job elsewhere.` });
    }
  };

  const startBatch = async (allowFreshQueue = false) => {
    if (runningRef.current || !consistentWorkers.length || (!allowFreshQueue && !queued.length)) return;
    if (typeof navigator !== "undefined" && navigator.locks) {
      try {
        await navigator.locks.request("gridsplit-image-generation-runner", { ifAvailable: true }, async (lock) => {
          if (!lock) { setNotice("Another GridSplit tab is already running the image queue."); return; }
          await runQueue();
        });
        return;
      } catch { /* Continue with the in-tab guard on browsers without a usable lock manager. */ }
    }
    await runQueue();
  };

  const runQueue = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    stopAfterCurrentRef.current = false;
    setIsRunning(true);
    const workerErrors: string[] = [];
    try {
      const pending = (await listImageJobs()).filter((job) => job.status === "queued");
      let cursor = 0;
      await Promise.allSettled(consistentWorkers.map(async (tunnel) => {
        while (!stopAfterCurrentRef.current) {
          const job = pending[cursor];
          if (!job) break;
          cursor += 1;
          try { await runOne(job, tunnel); }
          catch (error) {
            workerErrors.push(`${tunnel.label}: ${error instanceof Error ? error.message : "local image storage failed"}`);
            break;
          }
        }
      }));
      setJobs(await listImageJobs());
    } catch (error) {
      workerErrors.push(error instanceof Error ? error.message : "Could not read or update the local image queue.");
    } finally {
      runningRef.current = false;
      setIsRunning(false);
    }
    setNotice(workerErrors.length ? `Some worker tasks stopped safely: ${workerErrors.join(" · ")}` : stopAfterCurrentRef.current
      ? "Paused after the images already assigned to active workers finished. Remaining images stay queued."
      : "Image queue finished. Completed PNGs are saved in this browser's local library.");
  };

  const pauseAfterCurrent = () => {
    stopAfterCurrentRef.current = true;
    setNotice("No more images will be assigned. Jobs already running on Colab will finish and be saved.");
  };

  const checkOriginalWorker = async (job: ImageGenerationJob) => {
    if (!job.workerEndpoint) { setNotice("This job has no recorded Colab worker. It has not been resubmitted."); return; }
    const tunnel = tunnels.find((item) => item.url === job.workerEndpoint)
      ?? { id: crypto.randomUUID(), url: job.workerEndpoint, label: job.workerLabel || "Original Colab", checking: true };
    try {
      const health = await checkImageWorker(tunnel.url);
      if (job.workerId && job.workerId !== health.workerId) throw new Error("This tunnel now points to a different Colab worker. The image was not resubmitted.");
      const connected = { ...tunnel, health, error: undefined, checking: false };
      setTunnels((current) => current.some((item) => item.url === connected.url)
        ? current.map((item) => item.url === connected.url ? connected : item) : [...current, connected]);
      await persistJob({ ...job, status: "running", progress: job.progress ?? 0, error: undefined });
      await pollJob(job, connected);
      setJobs(await listImageJobs());
      setNotice("Checked the original Colab worker. The saved job result has been updated without submitting a new image.");
    } catch (error) {
      await persistJob({ ...job, status: "uncertain", error: error instanceof Error ? error.message : "Could not read the original worker." });
      setNotice(error instanceof Error ? error.message : "Could not read the original worker.");
    }
  };

  const downloadZip = async () => {
    if (!completed.length) return;
    setIsExporting(true);
    try {
      const zip = new JSZip();
      const imageFolder = zip.folder("gridsplit-generated-images");
      if (!imageFolder) throw new Error("Could not create the image export.");
      const manifest = completed.map((job, index) => ({
        order: index + 1, fileName: filenameFor(job, index), inputId: job.inputId, prompt: job.prompt,
        seed: job.seed, width: job.width, height: job.height, steps: job.steps, guidanceScale: job.guidanceScale,
        worker: job.workerLabel, generatedAt: job.updatedAt,
      }));
      completed.forEach((job, index) => imageFolder.file(filenameFor(job, index), job.image as Blob));
      imageFolder.file("manifest.json", JSON.stringify({ format: "gridsplit-generated-images", version: 1, images: manifest }, null, 2));
      const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
      downloadBlob(blob, "gridsplit-generated-images.zip");
      setNotice(`Exported ${completed.length} locally saved PNG image${completed.length === 1 ? "" : "s"}.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not export the PNG images."); }
    finally { setIsExporting(false); }
  };

  const addToProject = async (job: ImageGenerationJob) => {
    if (!targetProjectId || !job.image) return;
    setIsAdding(job.id);
    try {
      await onAddToProject(targetProjectId, job);
      const projectName = activeProjects.find((project) => project.id === targetProjectId)?.name || "project";
      setNotice(`Added ${job.inputId} to ${projectName}'s image sequence.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not add this image to the project."); }
    finally { setIsAdding(null); }
  };

  const removeJob = async (job: ImageGenerationJob) => {
    if (job.status === "running") return;
    await deleteImageJob(job.id);
    setJobs((current) => current.filter((item) => item.id !== job.id));
  };

  const retryFailedJob = async (job: ImageGenerationJob) => {
    await persistJob({ ...job, status: "queued", progress: 0, workerId: undefined, workerEndpoint: undefined,
      workerLabel: undefined, error: undefined });
    setNotice(`${job.inputId} returned to the queue. The original worker will reuse its job record and retry the failed generation.`);
  };

  return <section className="image-generation-view">
    <div className="image-generation-header">
      <div>
        <div className="studio-eyebrow"><Images size={14}/> COLAB IMAGE WORKERS · LOCAL LIBRARY</div>
        <h1>Generate images <em>in batches.</em></h1>
        <p>Paste your image JSON, connect one or more Colab tunnels, then start the whole queue. GridSplit assigns one image at a time to each ready worker and stores each PNG here.</p>
      </div>
      <button className="image-generation-button image-generation-download" type="button" onClick={downloadImageGenerationNotebook}>
        <Download size={15}/> Download Colab notebook
      </button>
    </div>

    {notice && <div className="image-generation-notice" role="status"><span>{notice}</span><button type="button" aria-label="Dismiss notice" onClick={() => setNotice("")}><X size={14}/></button></div>}

    <section className="image-generation-step-card">
      <div className="image-generation-step-title"><span>01</span><div><h2>Connect Colab workers</h2><p>Run the downloaded notebook in each Colab session, then paste all tunnel URLs below, one per line.</p></div><Server size={19}/></div>
      <div className="image-generation-tunnel-add">
        <textarea value={tunnelDraft} onChange={(event) => setTunnelDraft(event.target.value)} rows={2}
          placeholder={"https://worker-one.trycloudflare.com\nhttps://worker-two.trycloudflare.com"}
          aria-label="Paste one or more Colab tunnel URLs" spellCheck={false}/>
        <button type="button" className="image-generation-button" disabled={isChecking || isRunning} onClick={addTunnelLines}><Plus size={14}/> Add workers</button>
        <button type="button" className="image-generation-button image-generation-secondary" onClick={() => void checkWorkers()} disabled={!tunnels.length || isChecking || isRunning}>
          {isChecking ? <LoaderCircle className="image-generation-spin" size={14}/> : <RefreshCw size={14}/>} Check all
        </button>
      </div>
      <div className="image-generation-worker-list">
        {tunnels.map((tunnel) => <article key={tunnel.id} className="image-generation-worker">
          <div className="image-generation-worker-icon">{tunnel.checking ? <LoaderCircle className="image-generation-spin" size={16}/> : tunnel.error ? <CircleAlert size={16}/> : tunnel.health ? <Wifi size={16}/> : <Server size={16}/>}</div>
          <div className="image-generation-worker-main"><b>{tunnel.label}</b><span>{tunnel.url}</span>
            {tunnel.health && <small>{tunnel.health.gpuName} · {tunnel.health.modelId} · {tunnel.health.profileId.slice(0, 12)}</small>}
            {tunnel.error && <small className="image-generation-error-text">{tunnel.error}</small>}
          </div>
          <span className={`image-generation-badge ${tunnel.error ? "image-generation-badge-error" : tunnel.health ? "image-generation-badge-ready" : ""}`}>
            {tunnel.checking ? "CHECKING" : tunnel.error ? "OFFLINE" : tunnel.health ? "READY" : "NOT CHECKED"}
          </span>
          <button className="image-generation-icon-button" type="button" aria-label={`Remove ${tunnel.label}`} disabled={isRunning} onClick={() => setTunnels((current) => current.filter((item) => item.id !== tunnel.id))}><Trash2 size={14}/></button>
        </article>)}
        {!tunnels.length && <p className="image-generation-empty-workers">Your active Colab tunnel URLs will appear here.</p>}
      </div>
      {!!readyTunnels.length && <div className={`image-generation-profile ${profilesMatch && duplicateWorkerIds.size === 0 ? "" : "image-generation-profile-error"}`}>
        {profilesMatch && duplicateWorkerIds.size === 0 ? <CircleCheck size={15}/> : <AlertCircle size={15}/>} 
        {profilesMatch && duplicateWorkerIds.size === 0
          ? `${readyTunnels.length} ready worker${readyTunnels.length === 1 ? "" : "s"} · matching model, LoRA, runtime and GPU profile`
          : "Workers must use one matching model profile and distinct Colab sessions before the queue can start."}
      </div>}
    </section>

    <section className="image-generation-step-card">
      <div className="image-generation-step-title"><span>02</span><div><h2>Paste the complete JSON batch</h2><p>One global style guide and one shared quality profile keep the batch visually consistent. Use a different seed for every image.</p></div><FileJson size={19}/></div>
      <div className="image-generation-json-actions">
        <button type="button" className="image-generation-button image-generation-secondary" onClick={() => setJsonText(IMAGE_BATCH_EXAMPLE)}><FileJson size={14}/> Load example JSON</button>
        <label className="image-generation-button image-generation-secondary image-generation-file-button"><Upload size={14}/> Open JSON file<input type="file" accept=".json,application/json,text/json" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) void file.text().then((text) => { setJsonText(text); setNotice(`Loaded ${file.name}. Add it to the queue when ready.`); }).catch(() => setNotice("Could not read this JSON file."));
          event.currentTarget.value = "";
        }}/></label>
        <button type="button" className="image-generation-button image-generation-secondary" onClick={() => downloadBlob(new Blob([IMAGE_BATCH_EXAMPLE], { type: "application/json" }), "gridsplit-image-batch-example.json")}><Download size={14}/> Example file</button>
      </div>
      <textarea className="image-generation-json-input" value={jsonText} onChange={(event) => setJsonText(event.target.value)}
        placeholder={'Paste JSON with format "gridsplit-image-batch", version 1, a shared styleGuide, settings, and an images array.'}
        aria-label="Paste complete image generation JSON" spellCheck={false}/>
      <div className="image-generation-json-footer"><span>Supports {MAX_IMAGE_JOBS} prompts per batch · images stay in this browser after download from Colab.</span>
        <div className="image-generation-json-footer-actions">
          <button type="button" className="image-generation-button image-generation-primary" disabled={!jsonText.trim() || isRunning || !consistentWorkers.length || !profilesMatch} onClick={() => void generateJsonBatch()}><Play size={14}/> Generate batch with {consistentWorkers.length} worker{consistentWorkers.length === 1 ? "" : "s"}</button>
          <button type="button" className="image-generation-button image-generation-secondary" disabled={!jsonText.trim() || isRunning} onClick={() => void addJsonToQueue()}><Plus size={14}/> Add to queue</button>
        </div>
      </div>
      <details className="image-generation-json-help"><summary>Required JSON structure</summary><pre>{IMAGE_BATCH_EXAMPLE}</pre></details>
    </section>

    <section className="image-generation-step-card image-generation-queue-card">
      <div className="image-generation-step-title"><span>03</span><div><h2>Generate and review</h2><p>Each task has a stable fingerprint. Re-importing the same JSON skips saved work; uncertain jobs are only checked on their original worker.</p></div><ShieldCheck size={19}/></div>
      <div className="image-generation-controls">
        <label className="image-generation-project-select"><span>Optional: add generated images to a project</span><select value={targetProjectId} onChange={(event) => setTargetProjectId(event.target.value)}>
          <option value="">Keep them in the image library</option>
          {activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <button type="button" className="image-generation-button image-generation-primary image-generation-start" disabled={!consistentWorkers.length || !queued.length || isRunning || !profilesMatch} onClick={() => void startBatch()}>
          {isRunning ? <LoaderCircle className="image-generation-spin" size={15}/> : <Play size={15}/>} {isRunning ? "Generating…" : `Start all ${queued.length} queued`}
        </button>
        {isRunning && <button type="button" className="image-generation-button image-generation-secondary" onClick={pauseAfterCurrent}><Pause size={14}/> Pause after current</button>}
        <button type="button" className="image-generation-button image-generation-secondary" disabled={!completed.length || isExporting} onClick={() => void downloadZip()}><Download size={14}/>{isExporting ? "Packing…" : `Download all ${completed.length} images (ZIP)`}</button>
      </div>
      {isRunning && <div className="image-generation-run-status"><LoaderCircle className="image-generation-spin" size={15}/> Active workers will each finish their current image before pausing.</div>}
      {!!jobs.length && <div className="image-generation-counts">
        <span><b>{jobs.length}</b> total</span><span><b>{statusCounts.queued ?? 0}</b> queued</span><span><b>{statusCounts.running ?? 0}</b> running</span><span><b>{statusCounts.completed ?? 0}</b> saved</span><span><b>{(statusCounts.failed ?? 0) + (statusCounts.uncertain ?? 0)}</b> need review</span>
      </div>}
      {!consistentWorkers.length && !!queued.length && <div className="image-generation-blocked"><AlertCircle size={15}/>{!readyTunnels.length ? "Check at least one running Colab image worker to start." : "The connected Colab sessions report different generation profiles. Match their notebook, model, LoRA, software and GPU settings, then check them again."}</div>}
      {!jobs.length && <div className="image-generation-empty-queue"><Images size={22}/><b>Your local image library is ready</b><span>Add a JSON batch above, then start generation when at least one worker is connected.</span></div>}
      {!!jobs.length && <div className="image-generation-job-list">{[...jobs].sort((left, right) => right.createdAt.localeCompare(left.createdAt)).map((job) => <article className="image-generation-job" key={job.id}>
        {job.image && imageUrls[job.id] ? <img className="image-generation-thumbnail" src={imageUrls[job.id]} alt={`Generated image for ${job.inputId}`}/> : <div className={`image-generation-thumbnail image-generation-placeholder image-generation-placeholder-${job.status}`}>{job.status === "running" ? <LoaderCircle className="image-generation-spin" size={20}/> : <Images size={20}/>}</div>}
        <div className="image-generation-job-body"><div className="image-generation-job-heading"><b>{job.inputId}</b><span className={`image-generation-status image-generation-status-${job.status}`}>{job.status === "completed" ? <Check size={12}/> : job.status === "running" ? <LoaderCircle className="image-generation-spin" size={12}/> : job.status === "uncertain" || job.status === "failed" ? <CircleAlert size={12}/> : <Images size={12}/>} {job.status.toUpperCase()}</span></div>
          <p>{job.prompt}</p><small>{job.width} × {job.height} · {job.steps} steps · seed {job.seed}{job.workerLabel ? ` · ${job.workerLabel}` : ""}</small>
          {job.status === "running" && <div className="image-generation-progress"><span style={{ width: `${Math.max(2, Math.min(100, job.progress ?? 0))}%` }}/></div>}
          {job.error && <small className="image-generation-error-text">{job.error}</small>}
          <div className="image-generation-job-actions">
            {job.status === "completed" && job.image && <button type="button" className="image-generation-mini-action" onClick={() => downloadBlob(job.image as Blob, filenameFor(job, 0))}><Download size={13}/> Download PNG</button>}
            {job.status === "completed" && job.image && targetProjectId && <button type="button" className="image-generation-mini-action" disabled={isAdding === job.id} onClick={() => void addToProject(job)}><Plus size={13}/>{isAdding === job.id ? "Adding…" : "Add to project"}</button>}
            {job.status === "uncertain" && job.workerEndpoint && <button type="button" className="image-generation-mini-action" disabled={isRunning} onClick={() => void checkOriginalWorker(job)}><RefreshCw size={13}/> Check original worker</button>}
            {job.status === "failed" && <button type="button" className="image-generation-mini-action" disabled={isRunning} onClick={() => void retryFailedJob(job)}><RefreshCw size={13}/> Retry failed image</button>}
            {job.status !== "running" && <button type="button" className="image-generation-icon-button" aria-label={`Remove ${job.inputId} from local library`} onClick={() => void removeJob(job)}><Trash2 size={13}/></button>}
          </div>
        </div>
      </article>)}</div>}
      <div className="image-generation-storage-note"><ShieldCheck size={14}/> PNGs and job records are saved locally in this browser. Download a ZIP for a portable copy; deleting browser data removes the local library.</div>
    </section>
  </section>;
}
