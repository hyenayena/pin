# pin

The pin is a round 1.75" touch screen (Waveshare ESP32-S3-Touch-AMOLED-1.75) running [yenapin](https://github.com/hyenayena/yenapin). It talks with the chat: you send messages, read the answers, and answer the chat's questions and tool permissions on it, as you would in the terminal.

This module is yena's side: the endpoint, the paired pins, the bridge to the chat, the firmware it hands out, and the `pin` command.

| | |
|---|---|
| Category | `connector` |
| Commands | `pin` |
| Skill | [skills/pin/SKILL.md](skills/pin/SKILL.md), how a chat writes emotions |
| Depends on | `core`, `web`, `chat`; optional: `voice` |
| Credentials | `pin: write`, in the account module |
| Endpoint | `ws(s)://<host>/pin` on the yenapi host's web server (`host.server`); its own encryption, not behind the page sign-in |
| Data | `<data>/pins.json`, `<data>/firmware/`, `<data>/emotions/`, `<data>/pin/logs/` |
| Not exported | `pins.json` |
| Protocol | yenapin's `PROTOCOL.md` |

**More detail:** [docs/emotions.md](docs/emotions.md): the eyes, the emotion files, the editor page.

## Pairing (only you, never an assistant)

1. **Once:** `account grant pin`. The pin keys live in the account store (kind `pin`, account `pin-<name>`).
2. **On the pin:** Wi-Fi, then yena's address. It shows a 12-character code (valid 10 minutes).
3. **Here:** `pin pair <code> [name]` (the name defaults to `pin`, `pin2`, …). The pin connects at once.

To pair a pin again, choose Pair again in its settings: it shows a new code, and yena replaces its key under the same name. The old pairing works until the new one is done. For a pin that lost its key, name it: `pin pair <code> <name>`.

A paired pin answers questions and allows or denies tool calls as you do. `pin forget <name>` (or Forget pairing on the pin) drops its key.

## Commands

`help pin` gives every usage.

| Command | Assistant | What it does |
|---|---|---|
| `pin status` | safe | The endpoint, the firmware yena hands out, the pins (online or offline, firmware, last seen, debug mode), pins waiting to pair |
| `pin pair <code> [name]`, `pin forget <name>` | deny | Pairs a pin (a name already in use: this pin takes its place), or drops its key. Also refused for an assistant's run |
| `pin emotions [send\|play <name>]` | safe | The emotions, their folder and the files that do not read; sends them to online pins again, or plays one there |
| `pin debug <on\|off> [name]` | confirm | The pin's debug mode: late-frame and timing lines in its log, a frame counter on the screen |
| `pin logs show [name] [--lines <n>]` | confirm | The last lines (default 50) yena took of a pin's own log |
| `pin logs force [name] [count]` | confirm | yena takes the log at the pin's next connections (default 3), however short |

## The chat on the pin

The bridge follows the chat this process holds (chat's `currentChat()`). The chat lives in yena's service, so the pin shows the same chat as the windows.

- Messages, the answer being written, tool activity, questions and permissions go to every online pin; messages and answers come back.
- With the `io` module the questions and permissions of every chat come, eight at a time, with the name of the chat; `io off pin` stops them. Without it, those of the chat shown.
- A message sent while the chat answers waits (up to 3) until it is idle.
- New chat on the pin, or a message when none is open, opens a fresh one there.

## Voice

With the optional `voice` module installed, a pin that can talk (yenapin 0.6.0) is used by voice: hold its lower button, speak, let go. The words go to the chat as a message, and the answer is spoken on the pin, sentence by sentence as it is written.

| | With `voice` | Without it |
|---|---|---|
| On the pin | Only its eyes: no keyboard, no chat text | The keyboard and the chat |
| The conversation | In yena's windows | On the pin and in the windows |

- **Provider:** local or Gemini, and the voices, are chosen in yenapi's settings (Voice). While the chosen one is not ready (no models, no key) the pin keeps its eyes and says what is wrong; the state is looked at again every 30 s.
- **Short answers:** every message from the pin tells the assistant, unseen in the chat, that it came from the pin and whether it was spoken or typed, and asks for a brief answer; a spoken one gets a few sentences fit to be heard. Messages written in yena's windows are answered as usual.
- **Stopping:** a new recording or a tap silences the speech.
- **Interrupting:** a press of the button while yena speaks silences the pin at once and records in the same press: hold and speak, let go to send. Nothing more is made into speech; the whole answer stays in the chat, and the work goes on (the new message waits for its end). A tap only silences; while nothing sounds, a tap stops the answer, as before. A message still being turned into text when the next one is recorded goes to the chat too, but only the answer to the newest is spoken.
- **Questions:** a question of the chat can be answered by voice; a tool permission is only allowed or denied by touch.
- **Limits:** an answer longer than 1500 characters is spoken up to there, the rest is in the chat. A recording is at most 60 s.
- **Privacy:** text is redacted before it is spoken. Audio is never stored or logged.

## Firmware updates

They need no command. When a paired pin connects, or asks from its settings, yena:

1. looks for the newest release of yenapin on GitHub (at most once per 10 minutes, one look at a time);
2. downloads it when it is newer than the one it keeps, checking the signature of the release's `SHA256SUMS` (yena's release key, `src/release-key.ts`; an unsigned release is refused), then `yenapin.bin` against it, the ESP image header, the project name and the version;
3. offers it; the pin asks before it installs.

## The pin's log and debug mode

A pin keeps its ESP_LOG lines in flash and says in `auth` how many yena has not taken. yena asks for them (`ready` with `logs: true`) when:

- there are more than 200;
- the pin asks (its log is three quarters full);
- forced transfers are left (`pin logs force`).

Each part is stored in `<data>/pin/logs/<pin>.log` (0600, each line prefixed with `#<boot>`) and answered with `logs-ok`. A part already stored is not written twice. Above 8 MiB the file moves to `<pin>.1.log`. Pairing or forgetting a pin resets its log state; the stored lines stay.

The debug mode switches at the pin's next connection. The pin reports its mode in `auth` (`debug`); yena sends the wanted one in `ready` (`debug`) until the pin reports it. While it waits, `pin status` shows `off → on next`.

## Limits and safety

| `/pin`, a public WebSocket | Limit |
|---|---|
| `Origin` header | Refused (no browser) |
| Upgrades | 30 per address per minute |
| Sockets that have not authenticated | 16 |
| Handshake | 20 s (10 minutes while pairing) |
| Pins | At most 4 waiting to pair and 8 paired |
| One message, the send queue | 64 KiB, 1 MiB |
| Pings | Every 20 s; closed after 70 s of silence |

- **Encryption:** every frame after the handshake is sealed (ChaCha20-Poly1305, per-direction counters, fresh X25519 keys per connection); one that does not open ends the connection.
- **Firmware route:** `/pin/fw/<token>` is a public GET that serves the firmware only with a token yena gave a pin over the sealed channel (10 minutes). Integrity comes from the SHA-256 the pin got the same way.
- **Logs:** metadata only (pin names, versions, outcomes); never keys, codes or chat text.

## Data

| Path | What it holds |
|---|---|
| `<data>/pins.json` (0600) | Device ids, paired, last seen, firmware |
| `<data>/firmware/` (0600) | The image and its manifest |
| `<data>/emotions/` (0600 files) | The emotions |
| `<data>/pin/logs/` | The logs of the pins |
