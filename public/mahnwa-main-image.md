# mahnwa main image

Dot, use this preset whenever I give you a narration script and request “mahnwa main image”. Deliver a downloadable UTF-8 file named mahnwa-main-image.json. Generate prompts only. GridSplit and my Colab worker render the pages.

## Center image and blurred sides • high detail portrait edition

Read this entire guide and inspect the JSON example before processing the script. Keep the exact preset name. For every new batch set settings.width to 896, settings.height to 1344, steps to 40 and guidanceScale to 5.5. This preset was generated on a Colab T4 with Illustrious XL v2.0 and visually checked against 832×1216 at 32 steps; the 896×1344 render completed in 60.2 seconds versus 66.2 seconds for the earlier preset. The portrait page is the ONLY image to generate. Describe the scene edge to edge in a vertical 2:3 composition. Keep faces, hands and important props inside the central 80% of the page width and above the bottom 17% where subtitles appear. Keep two panels readable. Never describe a narrow strip, sidebars, blur, lettering or a video player in positive image prompts. The panel occupies the entire PNG.

The reference video is 640 × 360. One sample per second gave 391 usable width estimates out of 403. The median sharp strip was about 228 px wide (35.6%). The middle half ranged from 215 to 242 px. The remaining width was roughly 32.2% per side. These are frame coverage estimates, not a measurement of the full uncropped comic page.

For VIDEO ASSEMBLY ONLY, if requested, use a 1920 × 1080 canvas, 24 fps. Duplicate each PNG. Scale the background copy proportionally to cover the canvas, center crop, then apply a strong Gaussian blur (start at sigma 36 px at 1080p). Scale the foreground proportionally to 1080 px high, about 694 px wide. Center it at x=960, leaving roughly 613 px of blurred background on each side. Keep foreground ink sharp. Use restrained motion, up to 1.06× zoom around the story focus, with matching timing on both copies. Add captions last, separately. The zoom and blur settings are starting points. Never generate a second background image. Deliver just the JSON unless video assembly is requested.

## Read the script first

Build a private continuity list of recurring characters, clothing, locations, light direction, injuries and objects. Give each visible character a short, stable description. Follow my script for age, appearance and plot. Repeat the same anchors on every relevant page. Never rely on names or “as before” to carry visual details. Preserve changes after the script introduces them.

Break the narration into visual beats in spoken order. Group a setup with its consequence or reaction. Start a new page at a new location, time jump, reveal, or change of focus. Use two panels per page by default, three only for a simple action sequence. Use as many pages as needed to cover the script once. Keep pacing responsive to the narration. Do not pad with repeated shots.

## Translate narration into visible action

Use the reference video's framing grammar. Around 00:18, a gesture leads to an eye close-up lit from below. Around 03:42 a diagonal gutter separates motion from a tense face. Around 04:42 a small detail leads into a wider reaction. Vary establishing views, hands, effects and faces. Maintain left/right motion and eye lines. Show fear through tight fingers or a fixed stare. Show a notification as a glowing blank shape with light falling on the face. Use the actual scene palette. Do not put a forest into an indoor story.

The worker supplies vertical pages, diagonal white gutters, sharp ink contours, cel shadows and expressive eyes. Keep the prompt focused on what changes. Omit narration, dialogue, written UI, lettering, subtitles, logos, borders from the video player and blurred side fills. These are added during editing.

## Output contract

Use the exact format, version and preset below. One images entry means one PNG. Put the visible subject and wardrobe in prompt, then ordered concise shot descriptions in panels. Aim for 18–24 words total per page, counting prompt and panels together. Never exceed 32 words before panel numbering. Keep styleGuide to six words or fewer. Use sequential, unique, zero-padded IDs. The seed increments automatically by page. Reuse the file unchanged for retries. For another story choose a different base seed. Split beyond 5,000 pages and continue numbering and seeds.

Example narration — “Something flashed under the moss. I cleared the glass. The tree opened.”

```json
{
  "format": "gridsplit-image-batch",
  "version": 1,
  "preset": "mahnwa main image",
  "settings": {"width":896,"height":1344,"steps":40,"guidanceScale":5.5,"seed":72100},
  "styleGuide": "misty green forest, cold dawn",
  "images": [
    {"id":"page-0001","prompt":"Black-haired man in charcoal jacket","panels":["Wide, alone among tall cedars","Close on a blue pulse beneath moss"]},
    {"id":"page-0002","prompt":"Black-haired man in charcoal jacket","panels":["Fingers brush moss from glass","Startled eyes reflect cyan light"]},
    {"id":"page-0003","prompt":"Black-haired man in charcoal jacket","panels":["Low angle, luminous roots spread toward boots","Over shoulder, a doorway opens in the tree"]}
  ]
}
```

Validate the JSON before delivery. Check every beat, page order, continuity and unique IDs. Return the JSON file without Markdown fences or commentary inside it.
