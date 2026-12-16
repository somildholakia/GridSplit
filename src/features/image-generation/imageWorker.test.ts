import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadGeneratedImage, normalizeImageEndpoint } from "./imageWorker";

const endpoint = "https://fixture-worker.trycloudflare.com";
function fakeHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(33);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  view.setUint32(12, 0x49484452);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}
const serve = (bytes: Uint8Array<ArrayBuffer>) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes, { headers: { "Content-Type": "image/png" } })));

afterEach(() => vi.unstubAllGlobals());

describe("image worker output gate", () => {
  it("accepts the expected dimensions after decoding the image", async () => {
    serve(fakeHeader(576, 896));
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close })));
    await expect(downloadGeneratedImage(endpoint, "id", { width: 576, height: 896 })).resolves.toBeInstanceOf(Blob);
    expect(close).toHaveBeenCalledOnce();
  });
  it("rejects the wrong dimensions, an invalid header, and a decode failure", async () => {
    serve(fakeHeader(896, 576));
    await expect(downloadGeneratedImage(endpoint, "id", { width: 576, height: 896 })).rejects.toThrow(/dimensions/);
    serve(new Uint8Array(33));
    await expect(downloadGeneratedImage(endpoint, "id", { width: 576, height: 896 })).rejects.toThrow(/invalid PNG header/);
    serve(fakeHeader(576, 896));
    vi.stubGlobal("createImageBitmap", vi.fn(async () => { throw new Error("truncated fixture"); }));
    await expect(downloadGeneratedImage(endpoint, "id", { width: 576, height: 896 })).rejects.toThrow(/could not decode/);
  });
  it("accepts assigned tunnel origins but not API host or nondefault ports", () => {
    expect(normalizeImageEndpoint(endpoint + "/")).toBe(endpoint);
    expect(() => normalizeImageEndpoint("https://api.trycloudflare.com/")).toThrow();
    expect(() => normalizeImageEndpoint(endpoint + ":8443/")).toThrow();
  });
});
