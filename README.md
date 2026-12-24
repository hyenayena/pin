# pin

The pin is a round 1.75" touch screen (Waveshare ESP32-S3-Touch-AMOLED-1.75) running [yenapin](https://github.com/hyenayena/yenapin). It talks with the chat: you send messages, read the answers, and answer the chat's questions and tool permissions on it, as you would in the terminal.
This module is yena's side: the endpoint `ws(s)://<host>/pin` on the yenapi host's web server (`host.server`; its own encryption, not behind the page sign-in), the paired pins, the bridge to the chat, the firmware it hands out, and the `pin` command. The protocol: yenapin's `PROTOCOL.md`.

## Pairing (only you, never an assistant)
1. Once: `account grant pin` (the pin keys live in the account store, kind `pin`, account `pin-<name>`).
2. On the pin: Wi-Fi, then yena's address. It shows a 12-character code (valid 10 minutes).
3. Here: `pin pair <code> [name]` (the name defaults to `pin`, `pin2`, …). The pin connects at once.
A paired pin answers questions and allows or denies tool calls as you do. `pin forget <name>` (or Forget pairing on the pin) drops its key.

## Commands (`help pin`)
- `pin status` (safe): the endpoint, the firmware yena hands out, the pins (online or offline, firmware, last seen), pins waiting to pair.
- `pin pair <code> [name]`, `pin forget <name>` (deny; refused for an assistant).
- `pin emotions [send|play <name>]` (safe): the emotions, their folder and the files that do not read; send them to online pins again or play one there.
- `pin debug <on|off> [name]` (confirm): the pin's debug mode (late-frame and timing lines in its log, a frame counter on the screen) switches at its next connection. The pin reports its mode in `auth` (`debug`); yena sends the wanted one in `ready` (`debug`) until the pin reports it. `pin status` shows the mode (`off → on next` while it waits).
- `pin logs show [name] [--lines <n>]` (confirm): the last lines (default 50) yena took of a pin's own log. `pin logs force [name] [count]` (confirm): yena takes the log at the pin's next connections (default 3), however short.
- The pin's log: a pin keeps its ESP_LOG lines in flash and says in `auth` how many yena has not taken. yena asks for them (`ready` with `logs: true`) when there are more than 200, when the pin asks (its log is three quarters full), or while forced transfers are left; each part is stored in `<data>/pin/logs/<pin>.log` (0600, each line prefixed with `#<boot>`; above 8 MiB the file moves to `<pin>.1.log`) and answered with `logs-ok`. A part already stored is not written twice. Pairing or forgetting a pin resets its log state; the stored lines stay.
- Firmware updates need no command: when a paired pin connects or asks from its settings, yena looks for the newest release of yenapin on GitHub (at most once per 10 minutes, one look at a time), downloads it when it is newer than the one it keeps (`yenapin.bin` checked against the release's `SHA256SUMS`, the ESP image header, the project name and the version) and offers it; the pin asks before it installs.

## The chat
The bridge follows the chat this process holds (chat's `currentChat()`): messages, the answer being written, tool activity, questions and permissions go to every online pin; messages and answers come back. A message sent while the chat answers waits (up to 3) until it is idle. The chat lives in yena's service (chat 0.7.37), so the pin shows the same chat as the windows. New chat on the pin, or a message when none is open, opens a fresh one there.

## Voice
With the optional `voice` module installed, a pin that can talk (yenapin 0.6.0) is used by voice: hold its lower button, speak, let go. The words go to the chat as a message and the answer is spoken on the pin, sentence by sentence as it is written. The pin then shows only its eyes, no keyboard and no chat text; the whole conversation is in yena's windows. Without the module the pin keeps its keyboard and the chat on the screen.
- The provider (local or Gemini) and the voices are chosen in yenapi's settings (Voice). While the chosen one is not ready (no models, no key) the pin keeps its eyes and says what is wrong; the state is looked at again every 30 s.
- A new recording or a tap silences the speech. A question of the chat can be answered by voice; a tool permission is only allowed or denied by touch.
- Text is redacted before it is spoken. An answer longer than 1500 characters is spoken up to there; the rest is in the chat. A recording is at most 60 s. Audio is never stored or logged.

## Eyes and emotions
The pin draws two cartoon eyes: big on its home, small above everything else. An emotion has up to three
animations, which the pin plays in a random order, one loop at a time; each is a loop of key poses: size, openness,
roundness, egg shape, each eye's roll, brow slant, upper lids (also one lower than the other) and a curved lower lid,
gaze, cross-eyes, pupil size and height, shine, spacing, and the cartoon extras: moving the pair (x, y), turning and
tilting the head, one eye bigger, a wink drawn as ^, heart eyes, star pupils, X eyes, a tear running down, water on
the lower lid, red veins, shaking. The color tints the whites (pupils are black; hearts, stars, tears and veins keep
their own); an optional mark of a few characters ("?", "!", "zZ") bobs above the eyes. The pin springs between poses
and emotions (`bounce` 0 settles softly, 1 overshoots and springs back), adds blinks, small glances and breathing, and
shrinks the pair whenever a pose would reach past the round screen. Every part of an eye is a signed distance, so the
edges are smooth; only small squares near an edge are worked out pixel by pixel, and an eye that did not change is not
drawn again.
- Files: `<data>/emotions/<name>.json` (`.yena/pin/emotions/`): the first animation is `loop`/`keys`, the others are
  in `more` (`[{loop, keys}]`, at most two); a key leaves out what equals the neutral pose. 48 examples, three
  animations each: calm, happy, love, starstruck, surprised, angry, sad, crying, sleepy, wink, shy, scared,
  suspicious, asleep, skeptical, curious, ouch, stoned, pinkeye, nauseous, sick, tired, exhausted, annoyed, furious,
  rage, swearing, indignant, belligerent, hurt, disgusted, cynical, nervous, despondent, lonely, gloomy, dull, smug,
  bored, shocked, dismayed, puzzled, amazed, cheeky, content, comfy, yes, no. Each example is added once (one that
  comes with an update appears; one you deleted stays deleted, listed in `.examples`) and one nobody edited is
  updated with the module; edit them by hand or on the page **`/pin/eyes`** (signed-in): live preview drawn the same
  way as on the pin, tabs for the three animations, Play all, a timeline of key poses, sliders, the mark, Save (online
  pins get it at once) and Play on pin. The newer fields and the mark need yenapin 0.3.0; older firmware ignores them.
- `pin emotions` lists the emotions, the folder and the files that do not read; `pin emotions send` sends them to
  online pins again (after editing files by hand), `pin emotions play <name>` plays one there. Safe for assistants.
- The module's skill (`SKILL.md`) tells a chat how to write emotions: the format, every field, and what makes them
  expressive.
- A pin gets every emotion when it comes online; the one picked on the pin (Settings → Emotions) stays its choice.
- At most 64 emotions, 3 animations each and 12 key poses per animation; names are `[a-z][a-z0-9-]{0,23}`; numbers are clamped to their ranges.

## Limits and safety
- `/pin` is a public WebSocket: an `Origin` header is refused (no browser), 30 upgrades per address per minute, 16 sockets that have not authenticated, 20 s for the handshake (10 minutes while pairing), at most 4 pins waiting to pair and 8 paired, 64 KiB per message, 1 MiB send queue, pings every 20 s and a close after 70 s of silence.
- Every frame after the handshake is sealed (ChaCha20-Poly1305, per-direction counters, fresh X25519 keys per connection); one that does not open ends the connection.
- `/pin/fw/<token>` is a public GET that serves the firmware only with a token yena gave a pin over the sealed channel (10 minutes); integrity comes from the SHA-256 the pin got the same way.
- Logs: metadata only (pin names, versions, outcomes); never keys, codes or chat text. `<data>/pins.json` (0600): device ids, paired, last seen, firmware. `<data>/firmware/` (0600): the image and its manifest. `<data>/emotions/` (0600 files).
