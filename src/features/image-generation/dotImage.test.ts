import { describe, expect, it } from "vitest";
import { createImageJobs, DOT_PRESET, matchesImageWorker, parseImageBatchJson } from "./imageJobs";

const batch = { format: "gridsplit-image-batch", version: 1, preset: DOT_PRESET,
  images: [{ id: "page-0001", prompt: "Courier in fog", panels: ["Wide", "Close"] }, {id: "page-0002", prompt: "Dawn"}] };
describe("dot page import", () => {
  it("keeps reading order and stable IDs on reimport", async () => {
    const parsed = parseImageBatchJson(JSON.stringify(batch));
    const jobs = await createImageJobs(parsed);
    expect(jobs.map(job => job.batchIndex)).toEqual([0, 1]);
    expect(jobs[0]).toMatchObject({preset: DOT_PRESET, width:576, height:896, steps:30, prompt:"Courier in fog, 1. Wide, 2. Close"});
    expect((await createImageJobs(parsed)).map(job => job.id)).toEqual(jobs.map(job => job.id));
    expect(jobs[0].id).not.toBe(jobs[1].id);
  });
  it("preserves explicit older page sizes with separate job IDs", async () => {
    const fast = parseImageBatchJson(JSON.stringify(batch));
    const old = parseImageBatchJson(JSON.stringify({...batch,settings:{width:832,height:1216}}));
    expect(old.settings).toMatchObject({width:832,height:1216});
    expect((await createImageJobs(old))[0].id).not.toBe((await createImageJobs(fast))[0].id);
  });
  it("rejects incompatible pages and excessive prompt length", () => {
    expect(() => parseImageBatchJson(JSON.stringify({...batch,settings:{width:1216,height:832}}))).toThrow(/vertical/);
    expect(() => parseImageBatchJson(JSON.stringify({...batch,images:["word ".repeat(40)]}))).toThrow(/38 words/);
  });
});

const singleBatch = {
  format: "gridsplit-image-batch", version: 1, preset: DOT_PRESET, layout: "Single",
  images: [{ id: "shot-001", prompt: "Adult courier crossing a rainy square" }],
};

describe("dot video portraits", () => {
  it("defaults plain shots to Single and keeps the same ID across explicit and implicit forms", async () => {
    const explicit = parseImageBatchJson(JSON.stringify(singleBatch));
    const implicit = parseImageBatchJson(JSON.stringify({ ...singleBatch, layout: undefined }));
    expect(explicit.layout).toBe("Single");
    expect(implicit.layout).toBe("Single");
    expect(explicit.settings.negativePrompt).not.toMatch(/single.panel illustration/);
    expect(explicit.styleGuide).toMatch(/Single full-bleed/);
    const [shot] = await createImageJobs(explicit);
    const [same] = await createImageJobs(implicit);
    expect(shot.id).toBe(same.id);
    expect(shot).toMatchObject({ layout: "Single", width: 576, height: 896, steps: 30 });
    expect(matchesImageWorker(shot, { look: "mahnwa main", layout: "Single" })).toBe(true);
    expect(matchesImageWorker(shot, { look: "mahnwa main", layout: "Page" })).toBe(false);
    expect(matchesImageWorker(shot, { look: "Portrait", layout: "Single" })).toBe(false);
  });
  it("preserves legacy page IDs and keeps existing queued Page jobs compatible", async () => {
    const legacy = parseImageBatchJson(JSON.stringify(batch));
    const [page] = await createImageJobs(legacy);
    const [explicitPage] = await createImageJobs(parseImageBatchJson(JSON.stringify({ ...batch, layout: "Page" })));
    expect(legacy.layout).toBe("Page");
    expect(explicitPage.id).toBe(page.id);
    const oldFingerprint = JSON.stringify({
      preset: legacy.preset, format: legacy.format, version: legacy.version, styleGuide: legacy.styleGuide,
      prompt: page.prompt, negativePrompt: legacy.settings.negativePrompt, width: page.width, height: page.height,
      steps: page.steps, guidanceScale: page.guidanceScale, seed: page.seed,
    });
    const oldHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(oldFingerprint))))
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
    expect(page.id).toBe(oldHash);
    expect(matchesImageWorker({ preset: DOT_PRESET }, { look: "mahnwa main", layout: "Page" })).toBe(true);
    expect(matchesImageWorker({ preset: DOT_PRESET }, { look: "mahnwa main", layout: "Single" })).toBe(false);
    expect(matchesImageWorker({}, undefined)).toBe(true);
  });
  it("rejects Single batches with panel lists and invalid layout values", () => {
    expect(() => parseImageBatchJson(JSON.stringify({ ...batch, layout: "Single" }))).toThrow(/Remove panel arrays/);
    expect(() => parseImageBatchJson(JSON.stringify({ ...singleBatch, layout: "Other" }))).toThrow(/Single.*Page/);
  });
});
