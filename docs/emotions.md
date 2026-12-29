# Eyes and emotions

The pin draws two cartoon eyes: big on its home, small above everything else. [skills/pin/SKILL.md](../skills/pin/SKILL.md) tells a chat how to write emotions: the format, every field, and what makes them expressive. Back to the [README](../README.md).

## What an emotion is

An emotion has up to three animations, which the pin plays in a random order, one loop at a time. Each is a loop of key poses. A pose sets:

| Part | Fields |
|---|---|
| The eye | Size, openness, roundness, egg shape, each eye's roll, spacing, one eye bigger |
| Lids and brows | Brow slant, upper lids (also one lower than the other), a curved lower lid |
| The gaze | Gaze, cross-eyes, pupil size and height, shine |
| The pair | Moving it (x, y), turning and tilting the head, shaking |
| Cartoon extras | A wink drawn as ^, heart eyes, star pupils, X eyes, a tear running down, water on the lower lid, red veins |
| Color | Tints the whites. Pupils are black; hearts, stars, tears and veins keep their own |
| Mark | Optional, a few characters ("?", "!", "zZ") that bob above the eyes |

## How the pin draws it

- It springs between poses and emotions: `bounce` 0 settles softly, 1 overshoots and springs back.
- It adds blinks, small glances and breathing.
- It shrinks the pair whenever a pose would reach past the round screen.
- Every part of an eye is a signed distance, so the edges are smooth. Only small squares near an edge are worked out pixel by pixel, and an eye that did not change is not drawn again.

## Files

`<data>/emotions/<name>.json` (`.yena/pin/emotions/`):

- The first animation is `loop`/`keys`; the others are in `more` (`[{loop, keys}]`, at most two).
- A key leaves out what equals the neutral pose.
- The newer fields and the mark need yenapin 0.3.0; older firmware ignores them.

| Limit | Value |
|---|---|
| Emotions | 64 |
| Animations in an emotion | 3 |
| Key poses in an animation | 12 |
| Names | `[a-z][a-z0-9-]{0,23}` |
| Numbers | Clamped to their ranges |

## The examples

48 of them, three animations each: calm, happy, love, starstruck, surprised, angry, sad, crying, sleepy, wink, shy, scared, suspicious, asleep, skeptical, curious, ouch, stoned, pinkeye, nauseous, sick, tired, exhausted, annoyed, furious, rage, swearing, indignant, belligerent, hurt, disgusted, cynical, nervous, despondent, lonely, gloomy, dull, smug, bored, shocked, dismayed, puzzled, amazed, cheeky, content, comfy, yes, no.

- Each is added once: one that comes with an update appears; one you deleted stays deleted (listed in `.examples`).
- One nobody edited is updated with the module.

## Editing

**By hand:** change the files, then `pin emotions send` sends them to online pins again.

**On the page `/pin/eyes`** (signed-in): a live preview drawn the same way as on the pin, tabs for the three animations, Play all, a timeline of key poses, sliders, the mark, Save (online pins get it at once) and Play on pin.

## On the pin

A pin gets every emotion when it comes online; the one picked on the pin (Settings → Emotions) stays its choice. `pin emotions play <name>` plays one there. The commands are safe for assistants.
