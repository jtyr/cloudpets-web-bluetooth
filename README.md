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
- A **simple view** for everyday use: connect, record, pick the slot, send and
  toggle the heart light.
- An **advanced view** (`/#advanced`) with a message library on the server:
  record messages or add audio files in any format, listen to, download or
  delete them, upload any of them to any slot, play slots, control the heart
  light and volume, and watch a log (resizable, at the bottom of the screen).
- Switching between the views keeps the toy connected and both share the log.
- Colours follow the phone's light/dark setting.
- A multi-platform Docker image (`linux/amd64`, `linux/arm64`) that runs on a
  laptop, a Raspberry Pi or in Kubernetes.

| Simple view | Advanced view |
| --- | --- |
| ![Simple view: record button, slot picker and heart light toggles](docs/screenshot-simple.png) | ![Advanced view: message library, upload, toy controls and log](docs/screenshot-advanced.png) |

## Quick start

Run the image on a machine in the same Wi-Fi as the phone, replacing
`192.168.1.10` with the machine's LAN address:

```bash
docker run --detach --name cloudpets --restart unless-stopped \
    --publish 1234:8080 \
    --env CP_CERT_SAN=IP:192.168.1.10 \
    --volume cloudpets-certs:/app/certs \
    --volume cloudpets-data:/app/data \
    ghcr.io/jtyr/docker/cloudpets-web-bluetooth:latest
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
4. Record a message, choose the slot the paw plays (slot 2 by default) and
   send it. Then press the paw.

Image tags: `<major>.<minor>.<patch>` for each release, `<major>.<minor>` and
`<major>` for the latest release of that line, and `latest`.

## Behind a reverse proxy or on Kubernetes

When TLS is terminated by a reverse proxy or an ingress (e.g. with
cert-manager), turn off the built-in TLS and mount only the messages:

```bash
docker run --publish 8080:8080 --env CP_TLS=0 \
    --volume cloudpets-data:/app/data \
    ghcr.io/jtyr/docker/cloudpets-web-bluetooth:latest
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
| `POST` | `/api/files?name=NAME` | store a message: `.au` as is, other audio is encoded |
| `GET` | `/api/files/NAME` | `.au` bytes (`?download=1` as attachment, `?format=wav` decoded) |
| `DELETE` | `/api/files/NAME` | delete a stored message |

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
| `task pre-commit` | run all linters |

Local settings (`HOST_IP`, `HOST_PORT`, `IMAGE`, `CONTAINER`) can be put into a
`.env` file, which is ignored by Git.

Install the Git hooks once after cloning:

```bash
pre-commit install
```

Repository layout:

```text
Dockerfile              multi-stage, multi-platform image build
Taskfile.yaml           tasks for development
scripts/
  build.sh              clone the codec library and build cp_g7221 locally
  cp_g7221.c            encoder/decoder for the CloudPets .au format
  serve.py              web server: static files, encoding, message library API
  tasks.sh              helpers for the Taskfile
web/
  index.html            the app: simple and advanced views
  app.js                shared connection, log and view switching
  simple.js             simple view
  advanced.js           advanced view
  cloudpet.js           Web Bluetooth client for the toy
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
| Nothing plays from the chosen slot | Try the adjacent slot; the paw usually plays slot 2. |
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
of the toy copes badly with dropped slots. Pause the music or disconnect the
headphones before uploading; playing slots and the heart light usually work
either way.

Limits: about 40 seconds per slot (toy memory) and 5 slots. The audio is a
constant 16 kbit/s (about 2 KB/s, so about 80 KB per slot) and the BLE upload is
slow: tens of seconds for long messages.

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
| `config` | `...-0006-...` | model and setup date (read) |
| `led` | `...-0007-...` | heart LED (write) |
| `volume` | `...-0008-...` | volume (write/read) |

States: `1 IDLE`, `3 AUDIO_UPLOAD`, `5 PLAYBACK`, `7 AUDIO_DOWNLOAD`,
`9 BUFFER_PRIME`.

`cmd` opcodes:

| Bytes | Action |
| ------- | -------- |
| `[0, slot, 0,1,...,15]` | start upload to `slot` (18 bytes) |
| `[1]` | finish upload |
| `[2]` | start download |
| `[8, 1, N]` | play slot N (`N = 0` stops) |
| `[8, 2]` | record from the microphone to slot 1 |

`led`: `[mode, ms_lo, ms_hi, 100, 0]` (mode 0 off / 1 on / 2 blink). The app
uses 1000 ms for the slow blink and 250 ms for the fast blink.
`volume`: `[0, level]` (0-255).

Upload sequence: write the start command, wait for `BUFFER_PRIME`, then stream
`audio_send` in chunks of at most 20 bytes bounded by the buffer space the toy
grants via `data_req` notifications (requested bytes in little-endian bytes
0-1), then write `[1]`.

Slot numbering: the upload byte is **one less** than the slot number used by
`[8, 1, N]` and by the paw. The paw plays slot 2 (upload byte 1). The app
handles this conversion.

## Credits

- [`pdjstone/cloudpets-web-bluetooth`](https://github.com/pdjstone/cloudpets-web-bluetooth)
  (MIT) for the original Web Bluetooth demo and the device protocol.
- [`libg722_1`](https://github.com/timando/g722_1), Steve Underwood's G.722.1
  codec, which is cloned and compiled into the image at build time. See its
  `COPYING` file for the notice about the G.722.1 patents.

## License

[MIT](LICENSE)
