# GridSplit image generation

The **Image generation** page accepts a GridSplit image-batch JSON file and distributes its prompts across user-started Colab workers. GridSplit does not contain an image model or generate images in the browser.

## Start one or more Colab workers

1. Open **Image generation** in GridSplit and download `GridSplit_Image_Generation_Colab.ipynb`.
2. Open the notebook in each Colab account/session you want to use. Select a GPU runtime and run its cells.
3. Wait for the `GridSplit Image Tunnel` URL. Keep the notebook's final cell and runtime active.
4. Paste all Quick Tunnel URLs into GridSplit, one per line, and choose **Add workers**.
5. Choose **Check all**. GridSplit only starts a batch when the connected workers report the same model, resolved model revision, optional LoRA, runtime library versions, sampler, precision and GPU profile.

The notebook defaults to Hugging Face's SDXL base model with the Euler ancestral scheduler and FP16 inference. To use a style LoRA, edit `GRIDSPLIT_LORA_ID` and its revision in the notebook before starting it. Use identical settings in every Colab session in one batch. The site compares worker profiles and pauses if they differ.

Colab runtime creation and sign-in remain manual. Start one T4 notebook in each account and paste each temporary tunnel URL. Once workers match, paste or open the JSON batch and choose **Generate batch with N workers**; GridSplit adds it to the queue and automatically assigns one image at a time. **Start all** remains available for batches you previously queued.

You can paste another tunnel URL and choose **Add live workers** while images are generating. GridSplit checks the new worker against the active batch profile, then assigns future queued images to the least-assigned idle notebook. Images already submitted stay on their original notebook; uncertain jobs are never resubmitted elsewhere. New jobs added to the queue during a run are also picked up by the live scheduler.

## Batch JSON format

Use **Load example JSON** in the page, or provide a UTF-8 JSON file with this shape:

```json
{
  "format": "gridsplit-image-batch",
  "version": 1,
  "styleGuide": "Keep character design, linework, palette and lighting consistent across these cinematic story frames.",
  "settings": {
    "width": 1024,
    "height": 1024,
    "steps": 32,
    "guidanceScale": 5.5,
    "negativePrompt": "low quality, blurry, distorted anatomy, text, watermark",
    "seed": 41000
  },
  "images": [
    { "id": "scene-001", "prompt": "A courier waits in a rain-soaked alley at midnight, wide establishing shot." },
    { "id": "scene-002", "prompt": "The courier notices a glowing letter beneath a streetlamp, medium shot." }
  ]
}
```

`settings.seed` supplies a reproducible sequence of distinct seeds. An individual image may specify its own `seed`. Width and height must be multiples of 64, between 512 and 1536, and remain within the worker's pixel limit. Steps range from 12 to 60. Up to 500 prompts can be imported at once.

## Queue, duplicate handling and storage

- Each complete prompt/settings/seed combination has a stable SHA-256 job ID. Importing the same JSON again skips jobs already in the local library.
- The queue gives each worker one image at a time; distinct workers run in parallel. A browser lock prevents a second GridSplit tab from starting the same queue simultaneously.
- Each Colab worker caches a submitted job ID and returns its existing status/output if the same job is requested again. If a tunnel drops after submission, GridSplit marks that job uncertain and checks only the original worker. It never automatically sends an uncertain job to another worker.
- PNG bytes and job metadata are stored in browser IndexedDB. The optional **Add to project** action also stores an image in a selected project's production sequence. Use **Download all images (ZIP)** to save every completed PNG and a manifest in one click; browser data is not synchronized between devices.
- To export PNGs directly to Google Drive, download the current notebook, run its optional **Connect Google Drive** cell and approve the Colab Drive prompt before starting the worker. In GridSplit, choose a folder name under that notebook account's **My Drive**, select a worker marked **READY · DRIVE**, then choose **Save PNGs to Drive**. The folder is created if needed; PNGs are uploaded in verified chunks and duplicate files with the same content are skipped. A worker that was started from an older notebook must be restarted with the updated notebook to provide this endpoint.
- The style guide, prompts, negative prompt, image size, steps, guidance scale and seed are sent through the selected HTTPS Quick Tunnel. GridSplit sends no account credentials or model files.

Matching worker profiles, seeds, prompt style and generation settings keep a batch on one shared configuration. Diffusion output may still vary slightly between hardware or software builds; the page blocks a batch when the workers report different profiles.
