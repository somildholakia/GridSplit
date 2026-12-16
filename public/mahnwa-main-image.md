# Mahnwa Main image preset

Use this preset for original video artwork. First read the narration and plan one unique story beat per image. Export UTF-8 JSON, not artwork. Keep subjects recognizably consistent across shots: repeat essential features, outfit, accessories, props and setting. Vary camera height and framing to match what the narration reveals. Do not repeat a shot, add story beats, or show a reveal before it is spoken.

## Video portraits

- Set top-level `layout` to `"Single"`. Each entry is one uninterrupted, edge-to-edge illustration with one concise prompt. Do not include `panels` arrays, gutters, speech bubbles, captions or a background plate.
- Use the exact preset name `mahnwa main image`, 576 × 896 output (9:14), 30 steps and CFG 5.5. Keep faces and important details in the middle 80% of the portrait, with useful space at the bottom for captions added in editing. Start the prompt with the subject, action and camera angle. Aim for 18–24 words and keep the optional palette guide short; the worker checks the text encoder budget.
- Use unique sequential IDs and a different base seed for each new story. Leave an unchanged batch unchanged when resuming, so completed work is not generated again.
- Open **Image generation** in GridSplit. Connect an eligible worker set to **mahnwa main / Single**, and check its profile before starting. Use **Import dot & generate** for the JSON file, or paste the JSON into the batch field.
- Use a GPU runtime that permits external web UI interaction. Free managed Colab without available compute units is not eligible for the live GridSplit workflow. You can use the notebook's on-notebook sample cell without opening a tunnel. Keep temporary worker URLs private.

## Comic pages

For actual multi-panel comic pages, use `layout: "Page"`, ordered panel arrays, and a mahnwa main **Page** worker. Older preset files containing panel arrays are still treated as Page batches. A single batch does not mix video portraits and panel arrays.

## Video assembly

For a 1920 × 1080, 24 FPS edit, duplicate the approved portrait. Enlarge the background copy to cover the frame and apply Gaussian blur. Center the original sharp portrait at full frame height (about 694 px wide), giving roughly 32% blurred left, 36% sharp center, and 32% blurred right. Add captions separately and use narration-driven shot lengths. Do not generate separate background art.

See the [sample JSON](/mahnwa-main-image.json).
