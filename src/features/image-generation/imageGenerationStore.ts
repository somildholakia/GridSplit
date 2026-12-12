import type { ImageGenerationJob } from "./imageJobs";

const DATABASE = "gridsplit-image-generation";
const STORE = "jobs";
const VERSION = 1;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("This browser does not support local image storage."));
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the image generation library."));
    request.onblocked = () => reject(new Error("Image storage is blocked by another open GridSplit tab."));
  });
}

export async function listImageJobs(): Promise<ImageGenerationJob[]> {
  const db = await openDatabase();
  return new Promise<ImageGenerationJob[]>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).getAll();
    let jobs: ImageGenerationJob[] = [];
    request.onsuccess = () => { jobs = request.result as ImageGenerationJob[]; };
    transaction.oncomplete = () => resolve(jobs.sort((left, right) => left.createdAt.localeCompare(right.createdAt) || (left.batchIndex ?? 0) - (right.batchIndex ?? 0)));
    transaction.onerror = () => reject(transaction.error ?? new Error("Could not read the image generation library."));
  }).finally(() => db.close());
}

export async function addImageJobs(jobs: ImageGenerationJob[]): Promise<number> {
  if (!jobs.length) return 0;
  const seen = new Set<string>();
  const uniqueJobs = jobs.filter((job) => {
    if (seen.has(job.id)) return false;
    seen.add(job.id);
    return true;
  });
  const db = await openDatabase();
  return new Promise<number>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    let inserted = 0;
    for (const job of uniqueJobs) {
      const existing = store.get(job.id);
      existing.onsuccess = () => {
        if (!existing.result) {
          store.add(job);
          inserted += 1;
        }
      };
    }
    transaction.oncomplete = () => resolve(inserted);
    transaction.onerror = () => reject(transaction.error ?? new Error("Could not add images to the generation queue."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Adding images to the generation queue was cancelled."));
  }).finally(() => db.close());
}

export async function updateImageJob(job: ImageGenerationJob): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put(job);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Could not update this image job."));
  }).finally(() => db.close());
}

export async function deleteImageJob(id: string): Promise<void> {
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Could not delete this image job."));
  }).finally(() => db.close());
}

// Delete only the completed images the user confirmed. Other tabs may add jobs meanwhile.
export async function deleteCompletedImages(ids: Set<string>): Promise<number> {
  const db = await openDatabase();
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const request = tx.objectStore(STORE).openCursor();
    let removed = 0;
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (ids.has(String(cursor.primaryKey)) && cursor.value.status === "completed" && cursor.value.image) {
        cursor.delete();
        removed++;
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve(removed);
    tx.onabort = () => reject(tx.error ?? new Error("No images were deleted."));
  }).finally(() => db.close());
}
