import { describe, expect, it } from "vitest";
import { createImageJobs, DOT_PRESET, parseImageBatchJson } from "./imageJobs";

const batch = { format: "gridsplit-image-batch", version: 1, preset: DOT_PRESET,
  images: [{ id: "page-0001", prompt: "Courier in fog", panels: ["Wide", "Close"] }, {id: "page-0002", prompt: "Dawn"}] };
describe("dot page import", () => {
  it("keeps reading order and stable IDs on reimport", async () => {
    const parsed = parseImageBatchJson(JSON.stringify(batch));
    const jobs = await createImageJobs(parsed);
    expect(jobs.map(job => job.batchIndex)).toEqual([0, 1]);
    expect(jobs[0]).toMatchObject({preset: DOT_PRESET, width:896, height:1344, steps:40, prompt:"Courier in fog, 1. Wide, 2. Close"});
    expect((await createImageJobs(parsed)).map(job => job.id)).toEqual(jobs.map(job => job.id));
    expect(jobs[0].id).not.toBe(jobs[1].id);
  });
  it("preserves explicit earlier page sizes with separate job IDs", async () => {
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
