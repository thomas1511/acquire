# The investors (portrait.ts)

28 illustrated busts, `00.webp` … `27.webp`, 576×720, transparent. `CAST` in `src/ui/portrait.ts` lists them in file
order, with where the head is for the small frames. A new file needs a new `CAST` row, or the glob and the list drift
apart.

Made on 2026-10-06 with GPT Image 2.5 (Higgsfield): quality high, background transparent, aspect 4:5, 1.5 credits each.
Prompt, with the character in the middle:

> Character portrait illustration of a wealthy investor: *a woman in her forties with shoulder-length auburn waves,
> navy suit, patterned silk scarf at the neck, pearl stud earrings, measured smile*. Chest-up bust, shoulders turned
> three-quarters towards the viewer's left, head turned the same way, eyes looking towards the left edge of the image.
> Art style: Grand Theft Auto V loading-screen artwork — semi-realistic hand-drawn digital illustration, crisp confident
> dark ink outlines, cel shading with smooth airbrushed gradients, realistic anatomy and proportions, subtly stylised,
> rich saturated but grounded colours, strong key light from the left, cool shadow side on the right, thin warm rim
> light. A professional character, not a caricature. Isolated subject on a fully transparent background: no scenery, no
> backdrop shape, no text, no logo, no frame, no border. Framing: head in the upper third with a little headroom, the
> bust cut off at mid-chest by the bottom edge, centred.

The heads all come out turned to the left (the eyes vary); keep that, a scene puts the investor right of the building.

Processing (ffmpeg + cwebp): move the bust down so it stands on the bottom edge (some stop a few pixels short), scale
896×1120 → 576×720 with lanczos, `cwebp -q 80 -alpha_q 85 -m 6 -sharp_yuv`. The head crop in `CAST` is the centre of
the head (alpha, rows 6–20% below the top of the hair) and its top minus 0.04 × the width; the frame shows 0.6 × the
width.
