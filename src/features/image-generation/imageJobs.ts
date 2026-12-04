export const IMAGE_BATCH_FORMAT = "gridsplit-image-batch" as const;
export const MAX_IMAGE_JOBS = 500;

export type ImageGenerationSettings = {
  width: number;
  height: number;
  steps: number;
  guidanceScale: number;
  negativePrompt: string;
  baseSeed: number;
};

export type ImageGenerationInput = {
  format: typeof IMAGE_BATCH_FORMAT;
  version: 1;
  styleGuide: string;
  settings: ImageGenerationSettings;
  images: Array<{ id: string; prompt: string; seed: number }>;
};

export type ImageJobStatus = "queued" | "running" | "completed" | "failed" | "uncertain";

export type ImageGenerationJob = {
  id: string;
  inputId: string;
  prompt: string;
  styleGuide: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps: number;
  guidanceScale: number;
  seed: number;
  status: ImageJobStatus;
  createdAt: string;
  updatedAt: string;
  workerId?: string;
  workerEndpoint?: string;
  workerLabel?: string;
  progress?: number;
  error?: string;
  imageBytes?: number;
  imageMimeType?: string;
  image?: Blob;
};

const DEFAULT_SETTINGS: ImageGenerationSettings = {
  width: 1024,
  height: 1024,
  steps: 32,
  guidanceScale: 5.5,
  negativePrompt: "low quality, blurry, distorted anatomy, extra fingers, text, watermark, logo",
  baseSeed: 41000,
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${field} must be a number between ${min} and ${max}.`);
  }
  return value;
}

function wholeNumber(value: unknown, fallback: number, min: number, max: number, field: string): number {
  const number = boundedNumber(value, fallback, min, max, field);
  if (!Number.isSafeInteger(number)) throw new Error(`${field} must be a whole number.`);
  return number;
}

function optionalText(value: unknown, fallback: string, maxLength: number, field: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new Error(`${field} must be text no longer than ${maxLength} characters.`);
  }
  return value.trim();
}

export function parseImageBatchJson(text: string): ImageGenerationInput {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw new Error("The image batch is not valid JSON."); }
  if (!record(parsed)) throw new Error("The JSON root must be an object.");
  if (parsed.format !== IMAGE_BATCH_FORMAT || parsed.version !== 1) {
    throw new Error(`Use format "${IMAGE_BATCH_FORMAT}" with version 1. Download the example JSON for the required structure.`);
  }
  if (!Array.isArray(parsed.images) || parsed.images.length < 1 || parsed.images.length > MAX_IMAGE_JOBS) {
    throw new Error(`Add between 1 and ${MAX_IMAGE_JOBS} image prompts to the images array.`);
  }

  const rawSettings = record(parsed.settings) ? parsed.settings : {};
  const width = wholeNumber(rawSettings.width, DEFAULT_SETTINGS.width, 512, 1536, "settings.width");
  const height = wholeNumber(rawSettings.height, DEFAULT_SETTINGS.height, 512, 1536, "settings.height");
  if (width % 64 !== 0 || height % 64 !== 0 || width * height > 1_572_864) {
    throw new Error("Width and height must be multiples of 64, between 512 and 1536, with no more than 1,572,864 total pixels.");
  }
  const settings: ImageGenerationSettings = {
    width,
    height,
    steps: wholeNumber(rawSettings.steps, DEFAULT_SETTINGS.steps, 12, 60, "settings.steps"),
    guidanceScale: boundedNumber(rawSettings.guidanceScale, DEFAULT_SETTINGS.guidanceScale, 1, 15, "settings.guidanceScale"),
    negativePrompt: optionalText(rawSettings.negativePrompt, DEFAULT_SETTINGS.negativePrompt, 3000, "settings.negativePrompt"),
    baseSeed: wholeNumber(rawSettings.seed, DEFAULT_SETTINGS.baseSeed, 0, 2_147_483_647 - MAX_IMAGE_JOBS, "settings.seed"),
  };
  const styleGuide = optionalText(parsed.styleGuide, "", 3000, "styleGuide");
  const seenIds = new Set<string>();
  const images = parsed.images.map((value, index) => {
    if (!record(value)) throw new Error(`images[${index}] must be an object.`);
    const prompt = optionalText(value.prompt, "", 10000, `images[${index}].prompt`);
    if (!prompt) throw new Error(`images[${index}].prompt is required.`);
    const id = optionalText(value.id, `image-${String(index + 1).padStart(3, "0")}`, 120, `images[${index}].id`);
    if (!id || seenIds.has(id)) throw new Error(`images[${index}].id is empty or duplicated.`);
    seenIds.add(id);
    const seed = wholeNumber(value.seed, settings.baseSeed + index, 0, 2_147_483_647, `images[${index}].seed`);
    return { id, prompt, seed };
  });
  return { format: IMAGE_BATCH_FORMAT, version: 1, styleGuide, settings, images };
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createImageJobs(input: ImageGenerationInput, now = new Date().toISOString()): Promise<ImageGenerationJob[]> {
  const settings = input.settings;
  return Promise.all(input.images.map(async (image) => {
    const fingerprintData = {
      format: input.format,
      version: input.version,
      styleGuide: input.styleGuide,
      prompt: image.prompt,
      negativePrompt: settings.negativePrompt,
      width: settings.width,
      height: settings.height,
      steps: settings.steps,
      guidanceScale: settings.guidanceScale,
      seed: image.seed,
    };
    const id = await sha256(JSON.stringify(fingerprintData));
    return {
      id,
      inputId: image.id,
      prompt: image.prompt,
      styleGuide: input.styleGuide,
      negativePrompt: settings.negativePrompt,
      width: settings.width,
      height: settings.height,
      steps: settings.steps,
      guidanceScale: settings.guidanceScale,
      seed: image.seed,
      status: "queued" as const,
      createdAt: now,
      updatedAt: now,
    };
  }));
}

export const IMAGE_BATCH_EXAMPLE = JSON.stringify({
  format: IMAGE_BATCH_FORMAT,
  version: 1,
  styleGuide: "Cinematic illustrated story frames, consistent character design, rich color grading, clean linework, dramatic lighting, detailed environments.",
  settings: {
    width: 1024,
    height: 1024,
    steps: 32,
    guidanceScale: 5.5,
    negativePrompt: DEFAULT_SETTINGS.negativePrompt,
    seed: 41000,
  },
  images: [
    { id: "scene-001", prompt: "A young courier waits in a rain-soaked neon alley at midnight, wide establishing shot." },
    { id: "scene-002", prompt: "The same courier notices a glowing letter beneath a streetlamp, medium shot." },
    { id: "scene-003", prompt: "Close-up of the courier's hand opening the letter as blue light reflects in their eyes." },
  ],
}, null, 2);
