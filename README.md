# pin

The pin is a round 1.75" touch screen (Waveshare ESP32-S3-Touch-AMOLED-1.75) running [yenapin](https://github.com/hyenayena/yenapin). It talks with the chat: you send messages, read the answers, and answer the chat's questions and tool permissions on it, as you would in the terminal.
This module is yena's side: the endpoint `ws(s)://<host>/pin` on the web module's server (its own encryption, not behind the page sign-in), the paired pins, the bridge to the chat, the firmware it hands out, and the `pin` command. The protocol: yenapin's `PROTOCOL.md`.

## Pairing (only you, never an assistant)
1. Once: `account grant pin` (the pin keys live in the account store, kind `pin`, account `pin-<name>`).
2. On the pin: Wi-Fi, then yena's address. It shows a 12-character code (valid 10 minutes).
3. Here: `pin pair <code> [name]` (the name defaults to `pin`, `pin2`, …). The pin connects at once.
A paired pin answers questions and allows or denies tool calls as you do. `pin forget <name>` (or Forget pairing on the pin) drops its key.

## Commands (`help pin`)
- `pin status` (safe): the endpoint, the firmware yena hands out, the pins (online or offline, firmware, last seen), pins waiting to pair.
- `pin pair <code> [name]`, `pin forget <name>` (deny; refused for an assistant).
- Firmware updates need no command: when a paired pin connects or asks from its settings, yena looks for the newest release of yenapin on GitHub (at most once per 10 minutes, one look at a time), downloads it when it is newer than the one it keeps (`yenapin.bin` checked against the release's `SHA256SUMS`, the ESP image header, the project name and the version) and offers it; the pin asks before it installs.

## The chat
The bridge follows the chat this process holds (chat's `currentChat()`): messages, the answer being written, tool activity, questions and permissions go to every online pin; messages and answers come back. A message sent while the chat answers waits (up to 3) until it is idle. The chat lives in yena's service (chat 0.7.37), so the pin shows the same chat as the windows. New chat on the pin, or a message when none is open, opens a fresh one there.

## Eyes and emotions
The pin draws two cartoon eyes: big on its home, small above everything else. An emotion has up to three
animations, which the pin plays in a random order, one loop at a time; each is a loop of key poses (openness, size,
roundness, brow tilt, upper and lower lids, gaze, pupil size, shine, spacing, and the cartoon extras: moving the pair
around (x, y), one eye bigger, a wink drawn as ^, heart eyes, star pupils, X eyes, a tear running down, shaking). The
color is the eyes' (pupils are black; hearts, stars and tears keep their own). The pin springs between poses and
emotions (`bounce` 0 settles softly, 1 overshoots and springs back), adds blinks, small glances and breathing, and
shrinks the pair whenever a pose would reach past the round screen.
- Files: `<data>/emotions/<name>.json` (`.yena/pin/emotions/`): the first animation is `loop`/`keys`, the others are
  in `more` (`[{loop, keys}]`, at most two). Examples: calm, happy, love, starstruck, surprised, angry, sad, crying,
  sleepy, dizzy, wink, shy, scared, suspicious, three animations each. Each example is added once (one that comes with
  an update appears; one you deleted stays deleted, listed in `.examples`) and one nobody edited is updated with the
  module; edit them by hand or on the page **`/pin/eyes`** (signed-in): live preview drawn the same way as on the pin,
  tabs for the three animations, Play all, a timeline of key poses, sliders, Save (online pins get it at once) and
  Play on pin. Several animations, x and heart eyes need yenapin 0.2.5; older firmware plays the first animation.
- A pin gets every emotion when it comes online; the one picked on the pin (Settings → Emotions) stays its choice.
- At most 16 emotions, 3 animations each and 12 key poses per animation; names are `[a-z][a-z0-9-]{0,23}`; numbers are clamped to their ranges.

## Limits and safety
- `/pin` is a public WebSocket: an `Origin` header is refused (no browser), 30 upgrades per address per minute, 16 sockets that have not authenticated, 20 s for the handshake (10 minutes while pairing), at most 4 pins waiting to pair and 8 paired, 64 KiB per message, 1 MiB send queue, pings every 20 s and a close after 70 s of silence.
- Every frame after the handshake is sealed (ChaCha20-Poly1305, per-direction counters, fresh X25519 keys per connection); one that does not open ends the connection.
- `/pin/fw/<token>` is a public GET that serves the firmware only with a token yena gave a pin over the sealed channel (10 minutes); integrity comes from the SHA-256 the pin got the same way.
- Logs: metadata only (pin names, versions, outcomes); never keys, codes or chat text. `<data>/pins.json` (0600): device ids, paired, last seen, firmware. `<data>/firmware/` (0600): the image and its manifest. `<data>/emotions/` (0600 files).
