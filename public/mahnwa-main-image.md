# mahnwa main image

Dot, use this preset whenever I give you a narration script and request “mahnwa main image”. Deliver a downloadable UTF-8 file named mahnwa-main-image.json. Generate prompts only. GridSplit and my Colab worker render the pages.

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
  "settings": {"width":832,"height":1216,"steps":30,"guidanceScale":5.5,"seed":72100},
  "styleGuide": "misty green forest, cold dawn",
  "images": [
    {"id":"page-0001","prompt":"Black-haired man in charcoal jacket","panels":["Wide, alone among tall cedars","Close on a blue pulse beneath moss"]},
    {"id":"page-0002","prompt":"Black-haired man in charcoal jacket","panels":["Fingers brush moss from glass","Startled eyes reflect cyan light"]},
    {"id":"page-0003","prompt":"Black-haired man in charcoal jacket","panels":["Low angle, luminous roots spread toward boots","Over shoulder, a doorway opens in the tree"]}
  ]
}
```

Validate the JSON before delivery. Check every beat, page order, continuity and unique IDs. Return the JSON file without Markdown fences or commentary inside it.
