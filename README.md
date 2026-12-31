# cloudpets-web-bluetooth

[![Release](https://github.com/jtyr/cloudpets-web-bluetooth/actions/workflows/merge.yaml/badge.svg)](https://github.com/jtyr/cloudpets-web-bluetooth/actions/workflows/merge.yaml)
[![Latest release](https://img.shields.io/github/v/release/jtyr/cloudpets-web-bluetooth)](https://github.com/jtyr/cloudpets-web-bluetooth/releases/latest)
[![License: MIT](https://img.shields.io/github/license/jtyr/cloudpets-web-bluetooth)](LICENSE)

A self-hosted web app to record and upload audio messages to **CloudPets**
plush toys straight from a phone browser.

CloudPets toys connect to a companion phone app over Bluetooth Low Energy (BLE)
to store short audio messages that play when the toy's paw is pressed. The
original app and online service have been discontinued, so this project is a
small replacement: open a web page on your phone, record a message and send it
to the toy over Bluetooth.

## Features

- Bluetooth runs **phone-to-toy, entirely in the browser** (Web Bluetooth). The
  server never touches Bluetooth.
- A **simple view** for everyday use: connect, record and send the message to
  the slot the paw plays (the heart then blinks once), or save it in the message
  library for later. The last sent message is kept in the library as well
  (`last-sent-slot-2`), until the next one replaces it. An upload shows how long
  it takes. Messages can also be recorded without the toy nearby, e.g. by family
  far away. The heart light and the volume (in percent) are one tap away.
- An **advanced view** (`/#advanced`) with the message library on the server:
  record messages or add audio files in any format, listen to, rename, download
  or delete them, upload any of them to any slot or stream it, play slots,
  switch the game mode, control the heart light and volume, and watch a log
  (resizable, at the bottom of the screen).
- **Games** played with the toy's paws: **quizzes** about capital cities and
  simple maths (the toy asks, the red and the blue paw answer) and a **paw
  walk** through the messages in the slots (slot 1 is optional). The screen
  shows the paws and every press. In a quiz the heart is on while the toy talks,
  blinks slowly when it waits for an answer, blinks fast for a right one and
  stays dark for a wrong one. The cog wheel of a game shows its options, e.g.
  addition or subtraction, and starred games are listed first.
- **Streaming**: the toy can play audio while it arrives, without storing it in
  one of the message slots. The quiz speaks this way, so it starts at once and
  leaves the messages alone.
- Uploads answer the toy's data requests like the original app did, retry
  failed writes and reconnect when the toy drops the connection.
- The advanced view shows what was last uploaded to each slot and can clear a
  slot: it then says that it is empty.
- The volume is remembered between visits and shared by both views.
- Switching between the views keeps the toy connected and both share the log.
- Colours follow the phone's light/dark setting.
- A multi-platform Docker image (`linux/amd64`, `linux/arm64`) that runs on a
  laptop, a Raspberry Pi or in Kubernetes.

| Messages | Games | Advanced view |
| --- | --- | --- |
| ![Simple view: record button and heart light toggles](docs/screenshot-simple.png) | ![Games: a running quiz with the paws](docs/screenshot-games.png) | ![Advanced view: message library, upload, toy controls, game mode and log](docs/screenshot-advanced.png) |

## Quick start

Run the image on a machine in the same Wi-Fi as the phone, replacing
`192.168.1.10` with the machine's LAN address:

```bash
docker run --detach --name cloudpets --restart unless-stopped \
    --publish 1234:8080 \
    --env CP_CERT_SAN=IP:192.168.1.10 \
    --volume cloudpets-certs:/app/certs \
    --volume cloudpets-data:/app/data \
    ghcr.io/jtyr/docker/cloudpets-web-bluetooth/cloudpets-web-bluetooth:latest
```

Web Bluetooth only works on secure (HTTPS) pages, so the server generates a
self-signed certificate for the address in `CP_CERT_SAN` (and regenerates it
when the address changes). The volumes keep the certificate, so the phone has
to accept it only once, and the stored messages.

Then on the phone:

1. Turn Bluetooth on and use **Chrome on Android**. Web Bluetooth is not
   available in Firefox or Safari.
2. Open `https://192.168.1.10:1234` and accept the certificate warning once.
3. Tap the round button and select the toy.
4. Record a message and send it. The heart blinks once when it has arrived:
   press the paw to hear it.

Image tags: `<major>.<minor>.<patch>` for each release, `<major>.<minor>` and
`<major>` for the latest release of that line, and `latest`.

The image is signed by [Cosign](https://docs.sigstore.dev/) and contains an
SBOM.

## Behind a reverse proxy or on Kubernetes

When TLS is terminated by a reverse proxy or an ingress (e.g. with
cert-manager), turn off the built-in TLS and mount only the messages:

```bash
docker run --publish 8080:8080 --env CP_TLS=0 \
    --volume cloudpets-data:/app/data \
    ghcr.io/jtyr/docker/cloudpets-web-bluetooth/cloudpets-web-bluetooth:latest
```

The image runs as UID `10001`; on Kubernetes set `fsGroup: 10001` so it can
write to the mounted volume. Use `/healthz` for the liveness and readiness
probes. The app uses relative URLs, so it also works under a path prefix.

## Configuration

The server is configured by environment variables (the image defaults are in
brackets where they differ):

| Variable | Default | Meaning |
| ---------- | --------- | --------- |
| `CP_PORT` | `1234` (`8080`) | listen port (or the first CLI argument) |
| `CP_TLS` | `1` | `1` serves HTTPS with a self-signed cert, `0` plain HTTP |
| `CP_CERT_SAN` | `DNS:localhost` | cert subjectAltName, e.g. `IP:192.168.1.10,DNS:teddy.local` |
| `CP_CERT_DIR` | `<repo>/.certs` (`/app/certs`) | TLS certificate directory |
| `CP_DATA_DIR` | `<repo>/data` (`/app/data`) | stored messages |
| `CP_MAX_SEC` | `40` | maximum message length in seconds |
| `CP_MAX_UPLOAD` | `20` | maximum request body in MiB |
| `CP_WEB_DIR` | `<repo>/web` (`/app/web`) | static web root |
| `CP_ENC` | `<repo>/out/cp_g7221` (`/app/bin/cp_g7221`) | audio tool binary |

There is no authentication: anyone who can reach the server can manage the
stored messages. Keep it on the home network or put it behind an
authenticating proxy.

## HTTP API

| Method | Path | Description |
| -------- | ------ | ------------- |
| `GET` | `/healthz` | health check |
| `POST` | `/encode` | body: any audio; returns the CloudPets `.au` |
| `GET` | `/api/files` | JSON list of stored messages (name, size, seconds, mtime) |
| `POST` | `/api/files?name=NAME` | store a message: `.au` as is, other audio is encoded; `&replace=1` overwrites one with the same name |
| `GET` | `/api/files/NAME` | `.au` bytes (`?download=1` as attachment, `?format=wav` decoded) |
| `PATCH` | `/api/files/NAME?name=NEW` | rename a stored message |
| `DELETE` | `/api/files/NAME` | delete a stored message |
| `GET` | `/api/slots` | what was last uploaded to each slot (label, seconds, time) |
| `PUT` | `/api/slots/N?label=TEXT` | remember slot `N`; body: the `.au` data |
| `GET` | `/api/slots/N` | the `.au` data last uploaded to slot `N` |
| `DELETE` | `/api/slots/N` | forget slot `N` |
| `POST` | `/api/log` | log lines of the page, printed to the server log |

Names are reduced to `[A-Za-z0-9._-]` and get a numeric suffix when taken.

## Development

Requirements: Docker, [Task](https://taskfile.dev/) and
[pre-commit](https://pre-commit.com/). Running the server without Docker also
needs Python 3, `ffmpeg`, `openssl`, `git`, `gcc` and `make`.

Main tasks (`task` lists all of them):

| Task | Description |
| ------ | ------------- |
| `task run` | build the image and run it on the LAN (detects the host address) |
| `task logs` / `task stop` | follow the logs / remove the container |
| `task serve` | build the encoder and run the server locally without Docker |
| `task build:multi` | build the image for `linux/amd64` and `linux/arm64` |
| `task games` | speak the quiz texts (see [Quizzes](#quizzes)) |
| `task pre-commit` | run all linters |

Local settings (`HOST_IP`, `HOST_PORT`, `IMAGE`, `CONTAINER`) can be put into a
`.env` file, which is ignored by Git.

Install the Git hooks once after cloning:

```bash
pre-commit install
```

### Quizzes

A quiz is a JSON file in `games/`: the questions with their answer (`red` or
`blue`), the replies and the texts for each score. Questions can be split into
topics, which become options of the game. The spoken clips are
generated once with [ElevenLabs](https://elevenlabs.io/) and stored in
`web/games/`, so neither the image build nor the server needs an API key:

```bash
export ELEVENLABS_API_KEY=...
task games
task games -- --list-voices
```

Only clips whose text, voice or speed changed are generated again. A clip can
be up to 7.5 seconds long.

Repository layout:

```text
Dockerfile              multi-stage, multi-platform image build
Taskfile.yaml           tasks for development
games/                  quiz definitions
scripts/
  build_games.py        speak the quizzes with ElevenLabs into web/games/
  build.sh              clone the codec library and build cp_g7221 locally
  cp_g7221.c            encoder/decoder for the CloudPets .au format
  serve.py              web server: static files, encoding, message library API
  tasks.sh              helpers for the Taskfile
web/
  index.html            the app: simple and advanced views
  app.js                shared connection, log and view switching
  simple.js             simple view
  games.js              paw games: paw walk and quizzes
  advanced.js           advanced view
  cloudpet.js           Web Bluetooth client for the toy
  games/                generated quiz clips and their index
  advanced.html         redirect to /#advanced for old links
```

### Contributing and releases

Commit messages and pull request titles follow
[Conventional Commits](https://www.conventionalcommits.org/). Pull requests are
squash-merged with their title as the commit message, and every merge into
`main` that contains a `feat` (minor) or `fix` (patch) change, or a breaking
change marked with `!` (major), releases a new version automatically: the tag,
the GitHub release and the multi-platform image in GHCR.

## Troubleshooting

| Symptom | Fix |
| --------- | ----- |
| Upload stalls or drops | Fresh batteries; keep the phone within about 1 m. |
| Upload fails with Bluetooth headphones on | Pause the music or disconnect them (see below). |
| Something failed in the simple view | Open the advanced view and check the log. |
| A message plays scrambled | Upload it again. |
| Nothing plays from the chosen slot | Try the adjacent slot; the paw usually plays slot 2. |
| The toy reacts but plays nothing | Switch it off and on, then connect again. |
| A streamed message sounds choppy | Keep the phone close; disconnect Bluetooth headphones. |
| `Web Bluetooth unavailable` | Use Chrome on Android, over the HTTPS URL. |
| Cannot reach the page | Same Wi-Fi? Does the host firewall allow the port? |
| Certificate warning again | The host address changed: update `CP_CERT_SAN`. |

Other Bluetooth devices connected to the phone can break uploads, mainly
headphones or speakers streaming audio. The phone has a single Bluetooth radio
and shares its airtime between them: audio streaming takes most of it (even
more with high-quality codecs such as LDAC or aptX HD) and gets priority so the
sound doesn't stutter, while the toy only gets the time slots that are left. A
connection needs little traffic so it usually works, but an upload is a long
run of small writes (about 80 KB for a full slot) and the old, low-power radio
of the toy copes badly with dropped slots. If uploads fail, pause the music or
disconnect the headphones; playing slots and the heart light usually work either
way.

Limits: 40 seconds per message by default (`CP_MAX_SEC`). The slots 2 to 5 of a
toy hold at least 65 seconds each: messages of that length in all four of them
played to the end without damaging each other. That is also the most the header
of the audio format can describe (65.5 seconds), so longer ones were not tested.
The audio is a constant 16 kbit/s (about 2 KB/s) and an upload runs at up to
about 780 B/s, so it takes a bit under three times the length of the message.

The toy does not report whether the audio arrived intact, and on rare occasions
an upload without any error plays scrambled. Uploading the message again helps.

## Technical reference

### Audio format

A CloudPets `.au` file is a 32-byte header followed by the audio payload.

Header: seven little-endian `uint16` words then 18 fixed bytes.

| Word | Bytes | Value | Meaning |
| -----: | ------: | ------- | --------- |
| 0 | 0-1 | `0x5541` | magic, ASCII `"AU"` |
| 1 | 2-3 | `16000` | sample rate (Hz) |
| 2 | 4-5 | `1600` | constant |
| 3 | 6-7 | `1` | constant |
| 4 | 8-9 | `frames` | number of 20 ms frames |
| 5 | 10-11 | `0` | constant |
| 6 | 12-13 | `frames * 20` | payload size in 16-bit words |
| - | 14-31 | `0000000000000000000000001000ffffffff` | fixed tail |

Payload: **ITU-T G.722.1 (Siren7) at 16 kbit/s, 16 kHz mono**. Frames are 20 ms
(320 samples = 40 bytes) at a constant bitrate, so length and file size are
proportional (2000 bytes/s plus the 32-byte header). The payload bytes are
stored **least-significant-bit first**, so each byte is bit-reversed relative to
`libg722_1`'s output. `ffmpeg` can decode the stream (as `msnsiren`) but cannot
encode it, so `cp_g7221` uses `libg722_1` and flips the bit order.

To inspect a file, decode it to PCM with
`out/cp_g7221 decode in.au out.wav 16000 --bitrev`. To decode it with `ffmpeg`
instead, strip the 32-byte header and wrap the payload in a WAV with format tag
`0x028E` (Siren), 1 channel, 16000 Hz, 2000 bytes/s and block align 40.

### Bluetooth protocol

Device name prefix: `CloudPets`. Service and characteristics:

| Name | UUID | Use |
| ------ | ------ | ----- |
| service | `aaddf75d-a95a-0000-0000-3ca499b74009` | - |
| `cmd` | `...-0001-...` | commands (write) |
| `audio_send` | `...-0002-...` | upload payload (write, <=20 B chunks) |
| `audio_recv` | `...-0003-...` | download payload (notify) |
| `state` | `...-0004-...` | state machine (notify/read) |
| `data_req` | `...-0005-...` | upload flow control (notify) |
| `config` | `...-0006-...` | setup string: character and date (read/write) |
| `led` | `...-0007-...` | heart LED (write) |
| `volume` | `...-0008-...` | volume (write/read) |

Most of the details below were confirmed against the original CloudPets
Android app (version 2.3.3).

States:

| Value | State |
| ------- | ------- |
| `0` | invalid |
| `1` | idle |
| `2` | recording (toy microphone) |
| `3` | audio upload |
| `4` | unplayed recording |
| `5` | playback |
| `6` | audio streaming |
| `7` | audio download |
| `8` | getting the recording length |
| `9` | buffer prime (ready for upload data) |
| `10`-`14` | factory test modes |
| `15` | security key check failed |
| `16` | initialising |
| `17` | getting a return value |
| `18` | game mode: record paw pressed |
| `19` | game mode: play paw pressed |

`cmd` opcodes:

| Bytes | Action |
| ------- | -------- |
| `[0, slot, 0,1,...,15]` | start upload to upload byte `slot` (18 bytes) |
| `[1]` | finish upload |
| `[2]` | start download |
| `[8, 1, N]` | play slot N (`N = 0` stops) |
| `[8, 2]` | record from the microphone to slot 1 until stopped (reports no state) |
| `[11, on]` | game mode on (`1`) or off (`0`) |
| `[12, loops, ms]` | play slot 2 `loops` times, `ms` = clip length (both u16 LE) |

`led`: `[mode, ms_lo, ms_hi, 100, 0]` (mode 0 off / 1 on / 2 blink). The
original app blinked every 500 ms to announce a new message; this app uses
1000 ms for the slow blink and 250 ms for the fast blink, and the advanced view
any period from 100 to 3000 ms.
`volume`: `[0, level]` (0-255; the original app mapped the phone's media
volume onto the whole range). `config`: the setup string `<AA>MM_dd_HH_mm_ss`
(e.g. `0112_25_18_30_05`), written by the original app during setup: the
character chosen by the user (`00` bear, `01` cat, `02` dog, `03` bunny, `04`
unicorn) and the date. The simple view shows the picture of that animal.

Upload sequence:

1. Stop any loop (`[12, 1, 0, 1, 0]`) and wait until the toy reported `IDLE`
   **twice**. Commands sent before the second report can make the toy drop the
   connection or stay silent.
2. Write the start command and wait for `BUFFER_PRIME`.
3. The toy asks for data in blocks (first 1024 bytes, then 256 at a time) with
   `data_req` notifications (size in little-endian bytes 0-1). Answer each block
   on its own with `audio_send` chunks of at most 20 bytes: a chunk that spans
   two blocks corrupts the audio. Fill the last block up with `0x80`.
4. Write `[1]`, wait for `IDLE` and, after a pause of about 250 ms, set the game
   mode. The toy rejects commands sent right after an upload.

Do not send play or stop commands during an upload: the toy disconnects. Do only
one Bluetooth operation at a time, as Android rejects a second one while the
first is still running.

Uploads use confirmed writes, which reach up to about 770 B/s. Streaming to slot
1 has to keep up with the playback (2000 B/s), so it writes without response
every 9 ms, except for every 128th and the last chunk. The original app wrote at
least 14 ms apart in the same way for all uploads. Audio for slot 1 starts with
its 32-byte header sent twice. The upload is over about when the toy has played
everything.

At the end of a message the toy stops and reports `IDLE`. If the blocks were not
answered as described above it did so late or never, so the app also stops a
slot once its known length is over. An empty slot is reported like a message
without an end, so the app cannot tell whether a slot it did not fill is empty.

Now and then the toy answers play commands (state `17`) but plays nothing, in
any slot. Switching it off and on helps. This was seen after commands sent too
early, see step 1.

Slots: the upload byte is **one less** than the slot number used by
`[8, 1, N]`. The app handles this conversion. How the original app used them:

| Slot | Upload byte | Use |
| ------ | ------------- | ----- |
| 1 | 0 | streaming (plays while uploading); the toy's microphone records here |
| 2 | 1 | messages and lullabies; **the paw plays this slot** |
| 3-5 | 2-4 | game sounds, played by the app |

The paws, as seen from the front: the red one on the left is the record paw
(outside of the game mode it records to slot 1 while held), the blue one on the
right is the play paw.

Game mode: the paws no longer play or record; the toy reports a press as state
`18` (record paw) or `19` (play paw) and the app decides what to play. The
original app used it for games and for turning story pages, and turned it off
after sending a message. The presses are also reported while the toy streams.
After a press a slot only plays once the loop was reset as in step 1 above. The
app turns the game mode off when it connects, as the toy may still be in it.

## Credits

- [`pdjstone/cloudpets-web-bluetooth`](https://github.com/pdjstone/cloudpets-web-bluetooth)
  (MIT) for the original Web Bluetooth demo and the device protocol.
- The original CloudPets Android app by Spiral Toys, whose decompiled code
  documented game mode, looped playback, the slot usage and the upload pacing.
- [`libg722_1`](https://github.com/timando/g722_1), Steve Underwood's G.722.1
  codec, which is cloned and compiled into the image at build time. See its
  `COPYING` file for the notice about the G.722.1 patents.
- The quiz voice was generated with [ElevenLabs](https://elevenlabs.io/). The
  clips in `web/games/` are subject to the ElevenLabs terms, not to the MIT
  license.

## License

[MIT](LICENSE)
