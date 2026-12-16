import { useEffect, useMemo, useRef, useState } from "react";
import JSZip from "jszip";
import { AlertCircle, Check, CircleAlert, CircleCheck, CloudUpload, Download, FileJson, Images, LoaderCircle, Pause, Play, Plus, RefreshCw, Server, ShieldCheck, Trash2, Upload, Wifi, X } from "lucide-react";
import type { StudioProject } from "../../lib/projectStore";
import { DOT_PRESET, createImageJobs, IMAGE_BATCH_EXAMPLE, MAX_IMAGE_JOBS, matchesImageWorker, parseImageBatchJson, requiredMahnwaLayout, type ImageGenerationJob } from "./imageJobs";
import { deleteCompletedImages, addImageJobs, deleteImageJob, listImageJobs, updateImageJob } from "./imageGenerationStore";
import { checkImageWorker, downloadGeneratedImage, normalizeImageEndpoint, readImageJob, submitImageJob, uploadImageToDrive, type ImageWorkerHealth } from "./imageWorker";
import { downloadImageGenerationNotebook } from "./colabNotebook";
import "./image-generation.css";

type Tunnel = { id: string; url: string; label: string; health?: ImageWorkerHealth; checking?: boolean; error?: string };
type Props = {
  projects: StudioProject[];
  onAddToProject: (projectId: string, job: ImageGenerationJob) => Promise<void>;
};

const TUNNELS_KEY = "gridsplit.image-generation.tunnels.v1";
const DRIVE_FOLDER_KEY = "gridsplit.image-generation.drive-folder.v1";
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

function filenameForZip(index: number): string {
  return `${index + 1}.png`;
}

function filenameForDrive(job: ImageGenerationJob, index: number): string {
  const safe = job.inputId.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "image";
  return `${String(index + 1).padStart(4, "0")}-${safe}-${job.id.slice(0, 10)}.png`;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function readSavedDriveFolder(): string {
  try { return localStorage.getItem(DRIVE_FOLDER_KEY) || "GridSplit Images"; }
  catch { return "GridSplit Images"; }
}

export default function ImageGenerationStudio({ projects, onAddToProject }: Props) {
  const [jobs, setJobs] = useState<ImageGenerationJob[]>([]);
  const [tunnels, setTunnels] = useState<Tunnel[]>(readSavedTunnels);
  const [jsonText, setJsonText] = useState("");
  const [tunnelDraft, setTunnelDraft] = useState("");
  const [targetProjectId, setTargetProjectId] = useState("");
  const [driveFolderName, setDriveFolderName] = useState(readSavedDriveFolder);
  const [driveWorkerId, setDriveWorkerId] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isDriveExporting, setIsDriveExporting] = useState(false);
  const [isAdding, setIsAdding] = useState<string | null>(null);
  const [driveProgress, setDriveProgress] = useState<{ imageIndex: number; totalImages: number; fileName: string; chunkIndex: number; totalChunks: number } | null>(null);
  const [imageUrls, setImageUrls] = useState<Record<string, string>>({});
  const stopAfterCurrentRef = useRef(false);
  const runningRef = useRef(false);
  const eligibleWorkersRef = useRef<Tunnel[]>([]);
  const queueWakeRef = useRef<() => void>(() => {});
  const pendingQueueRef = useRef<ImageGenerationJob[]>([]);
  const runScopeRef = useRef<Set<string> | undefined>(undefined);
  const scheduledJobIdsRef = useRef(new Set<string>());
  const runProfileIdRef = useRef<string | null>(null);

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
    try { localStorage.setItem(DRIVE_FOLDER_KEY, driveFolderName); }
    catch { /* Keep the folder field usable for this tab if browser storage is full. */ }
  }, [driveFolderName]);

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
  const readyTunnels = useMemo(() => tunnels.filter((tunnel) => tunnel.health?.ready && !tunnel.error), [tunnels]);
  const profileIds = useMemo(() => new Set(readyTunnels.map((tunnel) => tunnel.health?.profileId).filter(Boolean)), [readyTunnels]);
  const duplicateWorkerIds = useMemo(() => new Set(readyTunnels.map((tunnel) => tunnel.health?.workerId)
    .filter((workerId, index, all) => Boolean(workerId) && all.indexOf(workerId) !== index)), [readyTunnels]);
  const consistentWorkers = useMemo(() => profileIds.size === 1 && duplicateWorkerIds.size === 0
    ? readyTunnels : [], [readyTunnels, profileIds, duplicateWorkerIds]);
  const driveWorkers = useMemo(() => readyTunnels.filter((tunnel) => tunnel.health?.driveMounted), [readyTunnels]);
  const profilesMatch = profileIds.size <= 1;
  const statusCounts = jobs.reduce<Record<string, number>>((counts, job) => {
    counts[job.status] = (counts[job.status] ?? 0) + 1;
    return counts;
  }, {});

  useEffect(() => {
    eligibleWorkersRef.current = consistentWorkers;
    queueWakeRef.current();
  }, [consistentWorkers]);

  useEffect(() => {
    if (!driveWorkers.some((tunnel) => tunnel.id === driveWorkerId)) {
      setDriveWorkerId(driveWorkers[0]?.id ?? "");
    }
  }, [driveWorkers, driveWorkerId]);

  const persistJob = async (job: ImageGenerationJob) => {
    const next = { ...job, updatedAt: localTime() };
    await updateImageJob(next);
    setJobs((current) => current.map((item) => item.id === next.id ? next : item));
    return next;
  };

  const appendNewQueuedJobs = (stored: ImageGenerationJob[]) => {
    if (!runningRef.current) return;
    for (const job of stored) {
      if (job.status === "queued" && (!runScopeRef.current || runScopeRef.current.has(job.id))
        && !scheduledJobIdsRef.current.has(job.id)) {
        scheduledJobIdsRef.current.add(job.id);
        pendingQueueRef.current.push(job);
      }
    }
    queueWakeRef.current();
  };

  const enqueueJsonBatch = async (source: string, dotOnly = false) => {
    setNotice("");
    try {
      const parsed = parseImageBatchJson(source);
      if (dotOnly && parsed.preset !== DOT_PRESET) throw new Error("Expected preset mahnwa main image. For other files use Open JSON file.");
      const generated = await createImageJobs(parsed);
      const inserted = await addImageJobs(generated);
      const currentJobs = await listImageJobs();
      setJobs(currentJobs);
      appendNewQueuedJobs(currentJobs);
      return { inserted, total: generated.length, jobs: currentJobs, ids: new Set(generated.map(job => job.id)), layout: parsed.layout };
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not add the image JSON to the queue.");
      return null;
    }
  };

  const addJsonToQueue = async (source = jsonText) => {
    const result = await enqueueJsonBatch(source);
    if (!result) return;
    const skipped = result.total - result.inserted;
    setNotice(`Split the JSON into ${result.total} image job${result.total === 1 ? "" : "s"}; ${result.inserted} unique job${result.inserted === 1 ? " was" : "s were"} added to the queue${skipped ? ` and ${skipped} duplicate request${skipped === 1 ? " was" : "s were"} skipped` : ""}.`);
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

  const importDot = async (file: File) => {
    if (runningRef.current || busy) return;
    setBusy(true);
    try {
      const source = (await file.text()).replace(/^\uFEFF/, "");
      setJsonText(source);
      const result = await enqueueJsonBatch(source, true);
      if (!result) return;
      const count = result.jobs.filter(job => result.ids.has(job.id) && job.status === "queued").length;
      if (!count) { setNotice("All images are already in the library. No duplicate jobs started."); return; }
      if (!consistentWorkers.length) {
        setNotice(`${count} images queued. Connect a mahnwa main worker in ${result.layout ?? "Page"} mode, check it, then import again to run only this file.`);
        return;
      }
      await startBatch(true, result.ids);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not read the dot file.");
    } finally { setBusy(false); }
  };

  const clearImages = async () => {
    if (busy || runningRef.current || !completed.length) return;
    if (!window.confirm(`Permanently delete all ${completed.length} completed images from this browser’s generation library? Queued jobs, projects, and exported files stay intact. This cannot be undone.`)) return;
    setBusy(true);
    try {
      const count = await deleteCompletedImages(new Set(completed.map(job => job.id)));
      setJobs(await listImageJobs());
      setNotice(`Deleted ${count} completed images from this browser.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not clear images."); }
    finally { setBusy(false); }
  };

  const addTunnelLines = async () => {
    const entries = tunnelDraft.split(/[\n,\s]+/).map((value) => value.trim()).filter(Boolean);
    if (!entries.length) { setNotice("Paste one or more Colab Quick Tunnel URLs first."); return; }
    const existing = new Set(tunnels.map((tunnel) => tunnel.url.toLowerCase()));
    const accepted: Tunnel[] = [];
    const rejected: string[] = [];
    for (const entry of entries) {
      try {
        const normalized = normalizeImageEndpoint(entry);
        if (existing.has(normalized.toLowerCase())) continue;
        existing.add(normalized.toLowerCase());
        accepted.push({ id: crypto.randomUUID(), url: normalized, label: `Colab ${tunnels.length + accepted.length + 1}`, checking: true });
      } catch (error) { rejected.push(`${entry}: ${error instanceof Error ? error.message : "invalid URL"}`); }
    }
    setTunnelDraft("");
    if (!accepted.length) {
      setNotice(`${rejected.length ? `${rejected.length} URL${rejected.length === 1 ? "" : "s"} rejected` : "Those tunnel URLs are already connected"}${rejected.length ? `: ${rejected.slice(0, 2).join(" · ")}` : "."}`);
      return;
    }

    setTunnels((current) => [...current, ...accepted]);
    setIsChecking(true);
    setNotice(`Checking ${accepted.length} new Colab worker${accepted.length === 1 ? "" : "s"}…`);
    const existingWorkerIds = new Set(tunnels.flatMap((tunnel) => tunnel.health?.workerId ? [tunnel.health.workerId] : []));
    const requiredProfileId = runningRef.current ? runProfileIdRef.current : null;
    const checked = await Promise.all(accepted.map(async (tunnel) => {
      try {
        const health = await checkImageWorker(tunnel.url);
        if (existingWorkerIds.has(health.workerId)) {
          return { ...tunnel, health, checking: false, error: "This URL points to a Colab worker that is already connected." };
        }
        existingWorkerIds.add(health.workerId);
        if (requiredProfileId && health.profileId !== requiredProfileId) {
          return { ...tunnel, health, checking: false, error: "This worker uses a different model profile from the active image batch." };
        }
        return { ...tunnel, health, checking: false, error: undefined };
      } catch (error) {
        return { ...tunnel, checking: false, error: error instanceof Error ? error.message : "Worker check failed." };
      }
    }));
    const checkedById = new Map(checked.map((tunnel) => [tunnel.id, tunnel]));
    setTunnels((current) => current.map((tunnel) => checkedById.get(tunnel.id) ?? tunnel));
    setIsChecking(false);
    const addedReady = checked.filter((tunnel) => tunnel.health?.ready && !tunnel.error).length;
    queueWakeRef.current();
    setNotice(`${addedReady} new worker${addedReady === 1 ? "" : "s"} ready${runningRef.current && addedReady ? "; remaining queued images are being balanced across the expanded worker pool while active images finish on their original notebooks" : ""}${rejected.length ? `; ${rejected.length} URL${rejected.length === 1 ? "" : "s"} rejected: ${rejected.slice(0, 2).join(" · ")}` : ""}.`);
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
    const assertRemoteProfile = () => {
      if (remote.profileId && remote.profileId !== tunnel.health?.profileId) {
        throw new Error("The worker model profile changed. No new image was submitted.");
      }
    };
    assertRemoteProfile();
    while (remote.status === "queued" || remote.status === "running") {
      await persistJob({ ...job, status: "running", progress: remote.progress, workerId: tunnel.health.workerId,
        workerEndpoint: tunnel.url, workerLabel: tunnel.label, error: undefined });
      await delay(1400);
      remote = await readImageJob(tunnel.url, job.id);
      assertRemoteProfile();
    }
    if (remote.status === "failed") {
      await persistJob({ ...job, status: "failed", progress: 0, workerId: tunnel.health.workerId,
        workerEndpoint: tunnel.url, workerLabel: tunnel.label, error: remote.error || "Image generation failed on Colab." });
      return;
    }
    if (remote.status !== "completed") throw new Error("The original Colab worker returned an unknown job status.");
    const image = await downloadGeneratedImage(tunnel.url, job.id, job);
    await persistJob({ ...job, image, status: "completed", progress: 100, workerId: tunnel.health.workerId,
      workerEndpoint: tunnel.url, workerLabel: tunnel.label,
      actualRenderWidth: typeof remote.actualRenderWidth === "number" ? remote.actualRenderWidth : undefined,
      actualRenderHeight: typeof remote.actualRenderHeight === "number" ? remote.actualRenderHeight : undefined,
      qualityFallback: typeof remote.qualityFallback === "boolean" ? remote.qualityFallback : undefined,
      imageBytes: image.size, imageMimeType: image.type || "image/png", error: undefined });
  };

  const runOne = async (job: ImageGenerationJob, tunnel: Tunnel): Promise<boolean> => {
    const workerId = tunnel.health?.workerId;
    if (!workerId) return false;
    const assigned = await persistJob({ ...job, status: "running", progress: 0, workerId,
      workerEndpoint: tunnel.url, workerLabel: tunnel.label, error: undefined });
    try {
      const accepted = await submitImageJob(tunnel.url, assigned, workerId);
      if (accepted.profileId && accepted.profileId !== tunnel.health?.profileId) {
        await persistJob({ ...assigned, status: "uncertain", error: "Worker profile changed after connection check. Check the original worker before retrying." });
        return false;
      }
      await pollJob(assigned, tunnel);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "The Colab worker stopped responding.";
      await persistJob({ ...assigned, status: "uncertain", error: `${message} Check this same worker before retrying; GridSplit will not assign this job elsewhere.` });
      return false;
    }
  };

  const startBatch = async (allowFreshQueue = false, ids?: Set<string>) => {
    if (runningRef.current || !consistentWorkers.length || (!allowFreshQueue && !queued.length)) return;
    eligibleWorkersRef.current = consistentWorkers;
    runProfileIdRef.current = consistentWorkers[0]?.health?.profileId ?? null;
    if (typeof navigator !== "undefined" && navigator.locks) {
      try {
        await navigator.locks.request("gridsplit-image-generation-runner", { ifAvailable: true }, async (lock) => {
          if (!lock) { setNotice("Another GridSplit tab is already running the image queue."); return; }
          await runQueue(ids);
        });
        return;
      } catch { /* Continue with the in-tab guard on browsers without a usable lock manager. */ }
    }
    await runQueue(ids);
  };

  const runQueue = async (ids?: Set<string>) => {
    if (runningRef.current) return;
    runningRef.current = true;
    stopAfterCurrentRef.current = false;
    runScopeRef.current = ids;
    setIsRunning(true);
    const workerErrors: string[] = [];
    try {
      pendingQueueRef.current = (await listImageJobs()).filter((job) => job.status === "queued" && (!ids || ids.has(job.id)));
      scheduledJobIdsRef.current = new Set(pendingQueueRef.current.map((job) => job.id));
      const assignmentCounts = new Map<string, number>();
      const activeWorkerIds = new Set<string>();
      const blockedWorkerIds = new Set<string>();
      const activeTasks = new Map<string, Promise<void>>();
      for (const tunnel of eligibleWorkersRef.current) {
        if (tunnel.health?.workerId) assignmentCounts.set(tunnel.health.workerId, 0);
      }

      const dispatch = () => {
        if (stopAfterCurrentRef.current) return;
        const idleWorkers = eligibleWorkersRef.current
          .filter((tunnel) => tunnel.health?.workerId && !activeWorkerIds.has(tunnel.health.workerId)
            && !blockedWorkerIds.has(tunnel.health.workerId));
        for (const tunnel of idleWorkers) {
          const workerId = tunnel.health?.workerId;
          if (workerId && !assignmentCounts.has(workerId)) assignmentCounts.set(workerId, 0);
        }
        while (pendingQueueRef.current.length && idleWorkers.length) {
          idleWorkers.sort((left, right) => {
            const leftCount = assignmentCounts.get(left.health?.workerId ?? "") ?? 0;
            const rightCount = assignmentCounts.get(right.health?.workerId ?? "") ?? 0;
            return leftCount - rightCount;
          });
          const tunnel = idleWorkers.shift();
          const workerId = tunnel?.health?.workerId;
          if (!tunnel || !workerId) break;
          const jobIndex = pendingQueueRef.current.findIndex(job => matchesImageWorker(job, tunnel.health?.profile));
          if (jobIndex === -1) continue;
          const [job] = pendingQueueRef.current.splice(jobIndex, 1);
          activeWorkerIds.add(workerId);
          assignmentCounts.set(workerId, (assignmentCounts.get(workerId) ?? 0) + 1);
          const task = runOne(job, tunnel)
            .then((workerAvailable) => {
              if (!workerAvailable) blockedWorkerIds.add(workerId);
            })
            .catch((error: unknown) => {
              blockedWorkerIds.add(workerId);
              workerErrors.push(`${tunnel.label}: ${error instanceof Error ? error.message : "local image storage failed"}`);
            })
            .finally(() => {
              activeWorkerIds.delete(workerId);
              activeTasks.delete(workerId);
              queueWakeRef.current();
            });
          activeTasks.set(workerId, task);
        }
      };

      while (true) {
        dispatch();
        if (activeTasks.size === 0) {
          if (!stopAfterCurrentRef.current && pendingQueueRef.current.length) {
            const missingLayouts = [...new Set(pendingQueueRef.current.filter(job =>
              !eligibleWorkersRef.current.some(({ health }) => matchesImageWorker(job, health?.profile)))
              .map(requiredMahnwaLayout).filter(Boolean))];
            workerErrors.push(missingLayouts.length
              ? `Remaining images need a mahnwa main worker in ${missingLayouts.join(" or ")} mode. Switch to the matching profile and check it before resuming.`
              : "No available workers. Remaining images are still queued.");
          }
          break;
        }
        await new Promise<void>((resolve) => { queueWakeRef.current = resolve; });
      }
      setJobs(await listImageJobs());
    } catch (error) {
      workerErrors.push(error instanceof Error ? error.message : "Could not read or update the local image queue.");
    } finally {
      runningRef.current = false;
      setIsRunning(false);
      runProfileIdRef.current = null;
      runScopeRef.current = undefined;
      pendingQueueRef.current = [];
      scheduledJobIdsRef.current.clear();
    }
    setNotice(workerErrors.length ? `Some worker tasks stopped safely: ${workerErrors.join(" · ")}` : stopAfterCurrentRef.current
      ? "Paused after the images already assigned to active workers finished. Remaining images stay queued."
      : "Image queue finished. Completed PNGs are saved in this browser's local library.");
  };

  const pauseAfterCurrent = () => {
    stopAfterCurrentRef.current = true;
    queueWakeRef.current();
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
        order: index + 1, fileName: filenameForZip(index), inputId: job.inputId, prompt: job.prompt,
        seed: job.seed, width: job.width, height: job.height, steps: job.steps, guidanceScale: job.guidanceScale,
        layout: requiredMahnwaLayout(job), actualRenderWidth: job.actualRenderWidth, actualRenderHeight: job.actualRenderHeight,
        qualityFallback: job.qualityFallback, worker: job.workerLabel, generatedAt: job.updatedAt,
      }));
      completed.forEach((job, index) => imageFolder.file(filenameForZip(index), job.image as Blob));
      imageFolder.file("manifest.json", JSON.stringify({ format: "gridsplit-generated-images", version: 1, images: manifest }, null, 2));
      const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
      downloadBlob(blob, "gridsplit-generated-images.zip");
      setNotice(`Exported ${completed.length} locally saved PNG image${completed.length === 1 ? "" : "s"}.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not export the PNG images."); }
    finally { setIsExporting(false); }
  };

  const exportToDrive = async () => {
    const tunnel = driveWorkers.find((item) => item.id === driveWorkerId) ?? driveWorkers[0];
    if (!tunnel?.health?.workerId || !tunnel.health.driveMounted) {
      setNotice("Connect a Colab worker with Google Drive mounted before exporting.");
      return;
    }
    const folderName = driveFolderName.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _().-]{0,79}$/.test(folderName)) {
      setNotice("Use a Drive folder name with 1–80 letters, numbers, spaces, dots, underscores, parentheses or hyphens.");
      return;
    }
    setIsDriveExporting(true);
    let saved = 0;
    let alreadyThere = 0;
    try {
      const storedJobs = await listImageJobs();
      const exportJobs = storedJobs.filter((job) => job.status === "completed" && job.image);
      if (!exportJobs.length) { setNotice("There are no completed PNGs to save to Drive yet."); return; }
      setJobs(storedJobs);
      for (let index = 0; index < exportJobs.length; index += 1) {
        const job = exportJobs[index];
        const fileName = filenameForDrive(job, index);
        setDriveProgress({ imageIndex: index + 1, totalImages: exportJobs.length, fileName,
          chunkIndex: 0, totalChunks: Math.ceil((job.image?.size ?? 0) / 1_000_000) });
        const result = await uploadImageToDrive(tunnel.url, tunnel.health.workerId, job.id, folderName, fileName, job.image as Blob,
          (chunkIndex, totalChunks) => setDriveProgress({ imageIndex: index + 1, totalImages: exportJobs.length, fileName, chunkIndex, totalChunks }));
        if (result.alreadyExists) alreadyThere += 1;
        else saved += 1;
      }
      setNotice(`Saved ${saved} PNG${saved === 1 ? "" : "s"} to Google Drive → My Drive → ${folderName}${alreadyThere ? `; ${alreadyThere} identical file${alreadyThere === 1 ? " was" : "s were"} already there` : ""}.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save the completed PNGs to Google Drive.");
    } finally {
      setIsDriveExporting(false);
      setDriveProgress(null);
    }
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
        <p>Paste your image JSON and start the queue. You can add matching Colab notebooks at any point; GridSplit balances the remaining images across the larger worker pool while current images finish on their assigned notebooks.</p>
      </div>
      <button className="image-generation-button image-generation-download" type="button" onClick={downloadImageGenerationNotebook}>
        <Download size={15}/> Download general worker notebook
      </button>
    </div>

    {notice && <div className="image-generation-notice" role="status"><span>{notice}</span><button type="button" aria-label="Dismiss notice" onClick={() => setNotice("")}><X size={14}/></button></div>}

    <section className="image-generation-step-card">
      <div className="image-generation-step-title"><span>01</span><div><h2>Connect Colab workers</h2><p>Paste tunnel URLs one per line. During generation, add a new URL here and GridSplit will check it and rebalance queued images automatically.</p></div><Server size={19}/></div>
      <div className="image-generation-tunnel-add">
        <textarea value={tunnelDraft} onChange={(event) => setTunnelDraft(event.target.value)} rows={2}
          placeholder={"https://worker-one.trycloudflare.com\nhttps://worker-two.trycloudflare.com"}
          aria-label="Paste one or more Colab tunnel URLs" spellCheck={false}/>
        <button type="button" className="image-generation-button" disabled={isChecking} onClick={() => void addTunnelLines()}><Plus size={14}/> {isRunning ? "Add live workers" : "Add workers"}</button>
        <button type="button" className="image-generation-button image-generation-secondary" onClick={() => void checkWorkers()} disabled={!tunnels.length || isChecking || isRunning}>
          {isChecking ? <LoaderCircle className="image-generation-spin" size={14}/> : <RefreshCw size={14}/>} Check all
        </button>
      </div>
      <div className="image-generation-worker-list">
        {tunnels.map((tunnel) => <article key={tunnel.id} className="image-generation-worker">
          <div className="image-generation-worker-icon">{tunnel.checking ? <LoaderCircle className="image-generation-spin" size={16}/> : tunnel.error ? <CircleAlert size={16}/> : tunnel.health ? <Wifi size={16}/> : <Server size={16}/>}</div>
          <div className="image-generation-worker-main"><b>{tunnel.label}</b><span>{tunnel.url}</span>
            {tunnel.health && <small>{tunnel.health.gpuName} · {tunnel.health.modelId} · {tunnel.health.profileId.slice(0, 12)}{tunnel.health.profile?.look && ` · ${tunnel.health.profile.look} · ${tunnel.health.profile.layout}`}{tunnel.health.driveMounted ? " · Google Drive ready" : ""}</small>}
            {tunnel.error && <small className="image-generation-error-text">{tunnel.error}</small>}
          </div>
          <span className={`image-generation-badge ${tunnel.error ? "image-generation-badge-error" : tunnel.health ? "image-generation-badge-ready" : ""}`}>
            {tunnel.checking ? "CHECKING" : tunnel.error ? "OFFLINE" : tunnel.health ? tunnel.health.driveMounted ? "READY · DRIVE" : "READY" : "NOT CHECKED"}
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
      <div className="image-generation-step-title"><span>02</span><div><h2>Import a story or paste JSON</h2><p>Each scene or page becomes one job. Use Single for one full-bleed video shot, or Page for comic layouts with panel arrays.</p></div><FileJson size={19}/></div>
      <p>Match the batch layout with the worker: mahnwa main + Single for video, or mahnwa main + Page for comics. Portraits default to 576 × 896. Add blurred sides only during editing. The general worker download is not the Mahnwa Main Studio notebook.</p>
      <div className="image-generation-json-actions">
        <label className="image-generation-button image-generation-primary image-generation-file-button"><Upload size={14}/> Import dot &amp; generate<input type="file" disabled={busy || isRunning || isChecking} accept=".json,application/json" onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void importDot(file);
        }}/></label>
        <a className="image-generation-button image-generation-secondary" href="/mahnwa-main-image.md" download>Instructions for dot</a>
        <a className="image-generation-button image-generation-secondary" href="/mahnwa-main-image.json" download>Sample story</a>
        <button type="button" className="image-generation-button image-generation-secondary" onClick={() => setJsonText(IMAGE_BATCH_EXAMPLE)}><FileJson size={14}/> Load example JSON</button>
        <label className="image-generation-button image-generation-secondary image-generation-file-button"><Upload size={14}/> Open JSON file<input type="file" accept=".json,application/json,text/json" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) void file.text().then((text) => { setJsonText(text); setNotice(`Loaded ${file.name}. Add it to the queue when ready.`); }).catch(() => setNotice("Could not read this JSON file."));
          event.currentTarget.value = "";
        }}/></label>
        <button type="button" className="image-generation-button image-generation-secondary" onClick={() => downloadBlob(new Blob([IMAGE_BATCH_EXAMPLE], { type: "application/json" }), "gridsplit-image-batch-example.json")}><Download size={14}/> Example file</button>
      </div>
      <textarea className="image-generation-json-input" value={jsonText} onChange={(event) => setJsonText(event.target.value)}
        placeholder={'Paste one complete JSON file: a gridsplit-image-batch, an array of image entries, or an object with images/pages/scenes/prompts. Each entry becomes one image job.'}
        aria-label="Paste complete image generation JSON" spellCheck={false}/>
      <div className="image-generation-json-footer"><span>Supports {MAX_IMAGE_JOBS} prompts per batch · images stay in this browser after download from Colab.</span>
        <div className="image-generation-json-footer-actions">
          <button type="button" className="image-generation-button image-generation-primary" disabled={busy || !jsonText.trim() || isRunning || !consistentWorkers.length || !profilesMatch} onClick={() => void generateJsonBatch()}><Play size={14}/> Split JSON &amp; generate with {consistentWorkers.length} worker{consistentWorkers.length === 1 ? "" : "s"}</button>
          <button type="button" className="image-generation-button image-generation-secondary" disabled={busy || !jsonText.trim() || isRunning} onClick={() => void addJsonToQueue()}><Plus size={14}/> Split JSON &amp; add to queue</button>
        </div>
      </div>
      <div className="image-generation-json-help"><p>Accepted collections: <code>images</code>, <code>pages</code>, <code>scenes</code>, <code>shots</code>, <code>prompts</code>, <code>storyboard</code>, or a root array. Use a <code>panels</code> array on an entry to describe the panels that belong together in one generated page. The shared manhwa style is applied automatically.</p><details><summary>View a complete example JSON file</summary><pre>{IMAGE_BATCH_EXAMPLE}</pre></details></div>
    </section>

    <section className="image-generation-step-card image-generation-queue-card">
      <div className="image-generation-step-title"><span>03</span><div><h2>Generate and review</h2><p>Each task has a stable fingerprint. New matching workers can take the least-assigned remaining jobs; uncertain jobs are only checked on their original worker.</p></div><ShieldCheck size={19}/></div>
      <div className="image-generation-controls">
        <label className="image-generation-project-select"><span>Optional: add generated images to a project</span><select value={targetProjectId} onChange={(event) => setTargetProjectId(event.target.value)}>
          <option value="">Keep them in the image library</option>
          {activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <button type="button" className="image-generation-button image-generation-primary image-generation-start" disabled={busy || !consistentWorkers.length || !queued.length || isRunning || !profilesMatch} onClick={() => void startBatch()}>
          {isRunning ? <LoaderCircle className="image-generation-spin" size={15}/> : <Play size={15}/>} {isRunning ? "Generating…" : `Start all ${queued.length} queued`}
        </button>
        {isRunning && <button type="button" className="image-generation-button image-generation-secondary" onClick={pauseAfterCurrent}><Pause size={14}/> Pause after current</button>}
        <button type="button" className="image-generation-button image-generation-secondary" disabled={!completed.length || busy || isRunning || isExporting || isDriveExporting || !!isAdding} onClick={() => void clearImages()}><Trash2 size={14}/> Delete all images</button>
        <button type="button" className="image-generation-button image-generation-secondary" disabled={!completed.length || isExporting} onClick={() => void downloadZip()}><Download size={14}/>{isExporting ? "Packing…" : `Download all ${completed.length} images (ZIP)`}</button>
      </div>
      <div className="image-generation-drive-export">
        <div className="image-generation-drive-heading"><CloudUpload size={17}/><div><b>Save images to Google Drive</b><span>Upload each completed PNG into a folder under the selected notebook account’s My Drive.</span></div></div>
        <div className="image-generation-drive-controls">
          <label><span>My Drive folder</span><input value={driveFolderName} onChange={(event) => setDriveFolderName(event.target.value)} maxLength={80} placeholder="GridSplit Images" aria-label="Google Drive destination folder name"/></label>
          <label><span>Colab notebook with Drive access</span><select value={driveWorkerId} onChange={(event) => setDriveWorkerId(event.target.value)} disabled={!driveWorkers.length}>
            {!driveWorkers.length && <option value="">No Drive connected</option>}
            {driveWorkers.map((tunnel) => <option key={tunnel.id} value={tunnel.id}>{tunnel.label} · {tunnel.health?.gpuName}</option>)}
          </select></label>
          <button type="button" className="image-generation-button image-generation-primary" disabled={!completed.length || !driveWorkers.length || !driveFolderName.trim() || isRunning || isDriveExporting} onClick={() => void exportToDrive()}>
            {isDriveExporting ? <LoaderCircle className="image-generation-spin" size={14}/> : <CloudUpload size={14}/>} {isDriveExporting ? "Saving to Drive…" : `Save ${completed.length} PNG${completed.length === 1 ? "" : "s"} to Drive`}
          </button>
        </div>
        {!driveWorkers.length && <p className="image-generation-drive-help">Download the updated Colab notebook, run its optional “Connect Google Drive” cell before starting the worker, then check the tunnel here. Only that Colab account’s mounted My Drive is used.</p>}
        {driveProgress && <div className="image-generation-drive-progress" role="status">Uploading {driveProgress.imageIndex} of {driveProgress.totalImages} · {driveProgress.fileName} · chunk {driveProgress.chunkIndex} of {driveProgress.totalChunks}</div>}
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
