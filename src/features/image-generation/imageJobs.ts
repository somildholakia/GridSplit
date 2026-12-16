export const DOT_PRESET = "mahnwa main image" as const;
export const IMAGE_BATCH_FORMAT = "gridsplit-image-batch" as const;
export const MAX_IMAGE_JOBS = 5_000;
export const MAX_IMAGE_PANELS = 12;
export type MahnwaLayout = "Single" | "Page";
export const SINGLE_MANHWA_STYLE_GUIDE = "Single full-bleed Korean manhwa illustration.";
export const SINGLE_MANHWA_NEGATIVE_PROMPT = "blurry, distorted anatomy, extra fingers, collage, panel borders, captions, speech bubbles, watermark, logo";

export function requiredMahnwaLayout(job: Pick<ImageGenerationJob, "preset" | "layout">): MahnwaLayout | undefined {
  // Old persisted preset jobs were only eligible for Page workers.
  return job.preset === DOT_PRESET ? job.layout ?? "Page" : undefined;
}

export function matchesImageWorker(
  job: Pick<ImageGenerationJob, "preset" | "layout">,
  profile?: { look?: string; layout?: string },
): boolean {
  const layout = requiredMahnwaLayout(job);
  return layout === undefined || (profile?.look === "mahnwa main" && profile.layout === layout);
}

export const DEFAULT_MANHWA_STYLE_GUIDE = "Full-color Korean manhwa page in Japanese manga book layout: every output is one complete image with multiple sequential comic panels, typically 3–5 unless the JSON lists an exact panel count. Use clear gutters, top-to-bottom reading order, varied cinematic framing, and consistent character faces, outfits, colors, and linework across every panel and page. Use polished inked illustration, expressive acting, detailed backgrounds, a controlled palette, and cinematic lighting. Keep content inside the page margins; avoid single-frame illustrations.";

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
  preset?: typeof DOT_PRESET;
  layout?: MahnwaLayout;
  styleGuide: string;
  settings: ImageGenerationSettings;
  images: Array<{ id: string; prompt: string; seed: number }>;
};

export type ImageJobStatus = "queued" | "running" | "completed" | "failed" | "uncertain";

export type ImageGenerationJob = {
  id: string;
  inputId: string;
  prompt: string;
  preset?: typeof DOT_PRESET;
  layout?: MahnwaLayout;
  styleGuide: string;
  negativePrompt: string;
  width: number;
  height: number;
  steps: number;
  guidanceScale: number;
  seed: number;
  status: ImageJobStatus;
  batchIndex?: number;
  createdAt: string;
  updatedAt: string;
  workerId?: string;
  workerEndpoint?: string;
  workerLabel?: string;
  progress?: number;
  error?: string;
  actualRenderWidth?: number;
  actualRenderHeight?: number;
  qualityFallback?: boolean;
  imageBytes?: number;
  imageMimeType?: string;
  image?: Blob;
};

const DEFAULT_SETTINGS: ImageGenerationSettings = {
  width: 1024,
  height: 1024,
  steps: 32,
  guidanceScale: 5.5,
  negativePrompt: "low quality, blurry, distorted anatomy, extra fingers, single-panel illustration, duplicated panels, repeated scene, broken panel gutters, inconsistent character design, random letters, watermark, logo",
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
  const root = record(parsed) ? parsed : null;
  if (root?.format === IMAGE_BATCH_FORMAT && root.version !== 1) {
    throw new Error(`This ${IMAGE_BATCH_FORMAT} file uses an unsupported version. Download the latest example JSON.`);
  }
  const imageCollectionNames = ["images", "pages", "scenes", "shots", "prompts", "storyboard", "frames"];
  const dot = root?.preset === DOT_PRESET;
  if (dot && (root?.format !== IMAGE_BATCH_FORMAT || !Array.isArray(root.images))) {
    throw new Error("Use the dot template with format gridsplit-image-batch, version 1 and an images array.");
  }
  const collectionName = root ? imageCollectionNames.find((key) => Array.isArray(root[key])) : undefined;
  const rawImages: unknown[] = Array.isArray(parsed) ? parsed
    : collectionName && root ? root[collectionName] as unknown[]
      : root && ("panels" in root || ["prompt", "imagePrompt", "image_prompt", "description", "scene", "visualPrompt"].some((key) => key in root))
        ? [root] : [];
  if (rawImages.length < 1 || rawImages.length > MAX_IMAGE_JOBS) {
    throw new Error(`Add between 1 and ${MAX_IMAGE_JOBS} image prompts to the images array.`);
  }

  const requestedLayout = root?.layout;
  if (requestedLayout !== undefined && (!dot || (requestedLayout !== "Single" && requestedLayout !== "Page"))) {
    throw new Error('Use layout "Single" or "Page" with the mahnwa main image preset.');
  }
  // Existing files with an explicit panel array retain the comic-page path.
  const hasPanels = rawImages.some(entry => record(entry)
    && (Array.isArray(entry.panels) || Array.isArray(entry.panelPrompts)));
  const layout = dot ? (requestedLayout ?? (hasPanels ? "Page" : "Single")) : undefined;
  if (layout === "Single" && hasPanels) {
    throw new Error("Single layout requires one prompt per image. Remove panel arrays or use Page layout.");
  }

  const rawSettings = root && record(root.settings) ? root.settings
    : root && record(root.qualitySettings) ? root.qualitySettings : {};
  const width = wholeNumber(rawSettings.width, dot ? 576 : DEFAULT_SETTINGS.width, 512, 1536, "settings.width");
  const height = wholeNumber(rawSettings.height, dot ? 896 : DEFAULT_SETTINGS.height, 512, 1536, "settings.height");
  if (width % 64 !== 0 || height % 64 !== 0 || width * height > 1_572_864) {
    throw new Error("Width and height must be multiples of 64, between 512 and 1536, with no more than 1,572,864 total pixels.");
  }
  const settings: ImageGenerationSettings = {
    width,
    height,
    steps: wholeNumber(rawSettings.steps, dot ? 30 : DEFAULT_SETTINGS.steps, 12, 60, "settings.steps"),
    guidanceScale: boundedNumber(rawSettings.guidanceScale, DEFAULT_SETTINGS.guidanceScale, 1, 15, "settings.guidanceScale"),
    negativePrompt: optionalText(rawSettings.negativePrompt, layout === "Single" ? SINGLE_MANHWA_NEGATIVE_PROMPT : DEFAULT_SETTINGS.negativePrompt, 3000, "settings.negativePrompt"),
    baseSeed: wholeNumber(rawSettings.seed, DEFAULT_SETTINGS.baseSeed, 0, 2_147_483_647 - MAX_IMAGE_JOBS, "settings.seed"),
  };
  const suppliedStyleGuide = optionalText(root?.styleGuide ?? root?.style, "", 2500, "styleGuide");
  if (dot && width >= height) throw new Error("Use a vertical page for mahnwa main image, such as 576 × 896.");
  const styleGuide = [layout === "Single" ? SINGLE_MANHWA_STYLE_GUIDE : dot ? "Vertical inked page" : DEFAULT_MANHWA_STYLE_GUIDE, suppliedStyleGuide].filter(Boolean).join("\n\n");
  const seenIds = new Set<string>();
  const images = rawImages.map((value, index) => {
    const entry = typeof value === "string" ? { prompt: value } : record(value) ? value : null;
    if (!entry) throw new Error(`Image ${index + 1} must be a text prompt or an object.`);
    const promptFields = ["prompt", "imagePrompt", "image_prompt", "visualPrompt", "visual_prompt", "visualDescription", "description", "sceneDescription", "scene", "text"];
    const directPromptValue = promptFields.map((field) => entry[field]).find((candidate) => typeof candidate === "string" && candidate.trim());
    const directPrompt = optionalText(directPromptValue, "", 10000, `images[${index}].prompt`);
    const panelValue = Array.isArray(entry.panels) ? entry.panels : Array.isArray(entry.panelPrompts) ? entry.panelPrompts : undefined;
    let panelPrompts: string[] = [];
    if (panelValue) {
      if (panelValue.length < 1 || panelValue.length > MAX_IMAGE_PANELS) {
        throw new Error(`Image ${index + 1} must have between 1 and ${MAX_IMAGE_PANELS} panel descriptions.`);
      }
      panelPrompts = panelValue.map((panel, panelIndex) => {
        if (typeof panel === "string") return optionalText(panel, "", 3000, `images[${index}].panels[${panelIndex}]`);
        if (!record(panel)) throw new Error(`Image ${index + 1}, panel ${panelIndex + 1} must be text or an object.`);
        const panelFields = ["prompt", "description", "scene", "action", "visual", "text", "beat"];
        const panelPrompt = panelFields.map((field) => panel[field]).find((candidate) => typeof candidate === "string" && candidate.trim());
        const parsedPanelPrompt = optionalText(panelPrompt, "", 3000, `images[${index}].panels[${panelIndex}]`);
        if (!parsedPanelPrompt) throw new Error(`Image ${index + 1}, panel ${panelIndex + 1} needs a prompt or description.`);
        return parsedPanelPrompt;
      });
    }
    if (panelPrompts.some((panelPrompt) => !panelPrompt)) {
      throw new Error(`Image ${index + 1} has an empty panel description.`);
    }
    if (dot && panelPrompts.length > 3) throw new Error(`Image ${index+1} needs at most three panels. Split longer sequences into pages.`);
    const prompt = dot
      ? [directPrompt, ...panelPrompts.map((panel, i) => `${i+1}. ${panel}`)].filter(Boolean).join(", ")
      : panelPrompts.length
      ? [directPrompt, `Create exactly ${panelPrompts.length} distinct panels inside this single comic page, in this order:`,
        ...panelPrompts.map((panelPrompt, panelIndex) => `Panel ${panelIndex + 1}: ${panelPrompt}`)].filter(Boolean).join("\n")
      : directPrompt;
    if (!prompt) throw new Error(`images[${index}].prompt is required.`);
    if (dot && prompt.split(/\s+/).length > 38) throw new Error(`Image ${index+1} exceeds 38 words. Shorten the scene and panels to keep them visible to Colab.`);
    if (prompt.length > 10000) throw new Error(`Image ${index + 1} prompt and panel details must total no more than 10,000 characters.`);
    const idValue = entry.id ?? entry.name ?? entry.title;
    const id = optionalText(typeof idValue === "number" ? String(idValue) : idValue,
      `image-${String(index + 1).padStart(3, "0")}`, 120, `images[${index}].id`);
    if (!id || seenIds.has(id)) throw new Error(`images[${index}].id is empty or duplicated.`);
    seenIds.add(id);
    const seed = wholeNumber(entry.seed, settings.baseSeed + index, 0, 2_147_483_647, `images[${index}].seed`);
    return { id, prompt, seed };
  });
  return { ...(dot ? {preset: DOT_PRESET, layout} : {}), format: IMAGE_BATCH_FORMAT, version: 1, styleGuide, settings, images };
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createImageJobs(input: ImageGenerationInput, now = new Date().toISOString()): Promise<ImageGenerationJob[]> {
  const settings = input.settings;
  return Promise.all(input.images.map(async (image, batchIndex) => {
    const fingerprintData = {
      preset: input.preset,
      ...(input.layout === "Single" ? { layout: input.layout } : {}),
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
      preset: input.preset,
      layout: input.layout,
      batchIndex,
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
  styleGuide: "Keep the same young courier with short black hair, a red scarf, and a dark coat throughout the story. Maintain one consistent color palette and character design on every page.",
  settings: {
    width: 1024,
    height: 1024,
    steps: 32,
    guidanceScale: 5.5,
    negativePrompt: DEFAULT_SETTINGS.negativePrompt,
    seed: 41000,
  },
  images: [
    { id: "page-001", prompt: "The courier discovers a glowing letter in a rain-soaked alley at midnight.", panels: [
      "Wide view of the narrow neon alley as the courier walks alone through heavy rain.",
      "The courier notices a sealed letter glowing beneath a streetlamp.",
      "Close view of the courier's hand reaching toward the letter as blue light reflects in their eyes.",
      "The letter opens by itself, revealing a strange symbol while the courier recoils in alarm.",
    ] },
    { id: "page-002", prompt: "The courier follows the mysterious symbol toward a hidden doorway.", panels: [
      "The courier studies the glowing symbol on the letter, tense and confused.",
      "The symbol projects a thin beam of blue light toward a brick wall.",
      "A hidden doorway begins to appear in the wall as rainwater ripples across the alley.",
      "The courier steps toward the dark entrance, making a cautious decision to enter.",
    ] },
  ],
}, null, 2);
