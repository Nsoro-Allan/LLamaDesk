<img src="src/Assets/favicon.png" width="80" height="80" >

# LLamaDesk

A fast, simple **local AI workbench** for your desktop. LLamaDesk runs models on your own machine with deep tuning controls and
concurrent serving, behind a clean interface that stays out of your way.

Built with **Tauri 2** (UI) and a **Rust engine daemon** on top of [llama.cpp](https://github.com/ggml-org/llama.cpp). Windows and Linux.
Your prompts, files and chats never leave your machine.

## What's in 0.3

| | |
|---|---|
| **Decoupled engine** | Model management and inference live in a separate Rust daemon (`llamadesk-daemon`) that runs with or without the GUI. It loads/unloads models, serves requests, and exposes an **OpenAI-compatible REST API** so Continue, Open WebUI, LangChain, scripts… can use your models. The desktop app is just a client. |
| **Developer mode** | One switch in Settings reveals an **Advanced settings** drawer: GPU layer offload (`-ngl`) with **VRAM auto-detect and suggestion**, batch / micro-batch (`-b`, `-ub`), flash attention, context length, **KV-cache quantization**, parallel chats, threads, plus live **engine logs**, hardware info and the API endpoint. |
| **Concurrent serving** | Continuous batching: several chats and API clients generate at the same time without blocking each other. **Split view** compares two models side by side with one shared prompt. Models **warm up** after loading for a faster first token. |
| **Practical optimizations** | Models load on demand and **unload when idle** (configurable). **Background downloads** with progress, speed, ETA, pause/resume. PDF / OCR / Word processing is fully async with progress, so the UI never blocks. |
| **Great math display** | LaTeX renders live while the answer streams (KaTeX): `$…$`, `$$…$$`, `\(…\)`, `\[…\]`, `\begin{align}`, matrices, cases… Multi-line equations render as one equation, currency like `$5` is not mistaken for math, code is never touched, and you can click an equation to copy its LaTeX. |
| **Export** | Any chat to **Markdown** or **PDF** (real vector math and syntax-highlighted code). Split chats export both panes. |
| **Still simple** | Same clean layout as before. New controls only appear when you need them. Ollama keeps working: its models are listed alongside the engine's. |

## How it works

```
 ┌────────────────────────────┐        HTTP / SSE        ┌──────────────────────────────┐
 │  LLamaDesk app (Tauri UI)  │ ───────────────────────▶ │  llamadesk-daemon (Rust)     │ ◀── OpenAI-compatible
 │  chats, split view, drawer │ ◀─ status, downloads ──  │  lifecycle · idle unload ·   │     clients (curl, IDEs…)
 └─────────────┬──────────────┘                          │  downloads · VRAM estimate   │
               │ (optional, direct)                      └──────────────┬───────────────┘
               ▼                                                        │ spawns one per loaded model
        Ollama (if installed)                                           ▼
                                                              llama-server (llama.cpp)
                                                              slots = parallel chats
```

The desktop app starts the daemon for you (and stops it when you quit). If you already run a daemon on the same port, the app simply
connects to it. If the daemon can't start, LLamaDesk still works with Ollama.

## Requirements

- Nothing else for the basics: on first launch open **Models** → **Install engine** (downloads the right llama.cpp build for your
  machine), then **Discover** a model and download it.
- Already use [Ollama](https://ollama.com)? Optional. Its models appear in the picker, and the engine can run the GGUF files Ollama
  already downloaded without copying them.
- GPU: NVIDIA, AMD and Intel GPUs work through the Vulkan build (default when a GPU is found); NVIDIA users can request the CUDA build for
  maximum speed (`POST /api/engine/install {"variant":"cuda"}`, see [docs/API.md](docs/API.md)). Apple Silicon uses Metal. CPU-only works too.
- A working microphone if you use voice input.
- For vision features you need a vision-capable model (a GGUF with a matching `mmproj` file next to it, e.g. Gemma 3, Qwen2.5-VL, LLaVA).
- For development / building from source:
  - [Node.js](https://nodejs.org/) (LTS)
  - [Rust](https://www.rust-lang.org/tools/install)
  - Platform-specific dependencies (see below and [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/))

### Linux system packages (build / from source)

On Ubuntu / Debian:

```bash
sudo apt-get update
sudo apt-get install -y \
  libwebkit2gtk-4.1-dev \
  libappindicator3-dev \
  librsvg2-dev \
  patchelf \
  libssl-dev \
  libasound2-dev \
  build-essential \
  cmake \
  pkg-config
```

- `libasound2-dev` is required for microphone capture (ALSA / `cpal`)
- `cmake` and `build-essential` are required to compile Whisper (`whisper-rs-sys`)

## Download

Get the latest installer from the [Releases](https://github.com/Nsoro-Allan/LLamaDesk/releases) page: `.msi` / `.exe` for Windows,
`.AppImage` / `.deb` for Linux. The engine daemon is bundled.

## Quick start (development)

```bash
git clone https://github.com/Nsoro-Allan/LLamaDesk.git
cd LLamaDesk
npm install

# build the engine daemon once (the app looks for it in daemon/target/)
npm run daemon:build

# run the desktop app
npm run tauri dev
```

No Rust toolchain handy, or working on the UI only? `npm run mock` serves the UI at http://127.0.0.1:1420 together with a mock
engine and mock Ollama, so you can develop and test the whole interface in a plain browser.

### Run the engine headless

```bash
npm run daemon                      # or: llamadesk-daemon serve
llamadesk-daemon serve --host 0.0.0.0 --api-key mysecret --load Qwen3-8B --idle-timeout 900
```

Then point any OpenAI client at `http://127.0.0.1:11500/v1`. Full reference: [docs/API.md](docs/API.md).

| Flag / env var | Meaning |
|---|---|
| `--host`, `--port` (`LLAMADESK_HOST`, `LLAMADESK_PORT`) | Listen address (default `127.0.0.1:11500`) |
| `--api-key` (`LLAMADESK_API_KEY`) | Require `Authorization: Bearer …` (always use with a non-loopback host) |
| `--data-dir` (`LLAMADESK_HOME`) | Config, models and engine (default `~/.llamadesk`) |
| `--models-dir` (`LLAMADESK_MODELS`) | Models folder (default `~/.llamadesk/models`) |
| `--llama-server` (`LLAMADESK_LLAMA_SERVER`) | Use your own llama.cpp build |
| `--load MODEL` | Load a model at startup (repeatable) |
| `--idle-timeout SECS`, `--no-warmup` | Idle unload (0 = never), disable warm-up |

## Building installers locally

```bash
npm run build:app
```

This builds the daemon, copies it to `src-tauri/binaries/` as a sidecar, and runs `tauri build` with `src-tauri/tauri.sidecar.conf.json`.
Installers appear in `src-tauri/target/release/bundle/`:

- **Windows** → `.msi` / `.exe`
- **Linux** → `.AppImage` / `.deb`

## App icon

The project uses `src/Assets/favicon.png` as the source icon.

To regenerate all platform icons:

```bash
npm run tauri icon src/Assets/favicon.png
```

This updates the files in `src-tauri/icons/`. Commit the generated icons so builds (including GitHub Actions) use the correct icon.

## Usage

- Pick a model in the message box, type, press **Enter** (**Shift+Enter** for a new line).
- The first message to an unloaded model loads it automatically ("Loading …" is shown); it is unloaded again after the idle timeout.
- **Temporary chat** isn't saved. **Pin**, **rename** (double-click) and **search** chats in the sidebar.
- Hover a message to **edit** it and regenerate; use **Regenerate** or **Continue** under a reply. Messages typed while a reply is
  generating are **queued**.
- Reasoning models show their thinking in a collapsible block; the lightbulb toggles thinking on/off for models that support it.

### Developer mode and advanced tuning

Settings → **Developer mode**, then the sliders button in the top bar opens the drawer. Changes apply with **Apply & reload** and are
saved per model.

| Control | llama.cpp flag | What it does |
|---|---|---|
| GPU offload | `-ngl` | Layers on the GPU. **Auto** uses your *free* VRAM to pick the maximum that fits; the meter shows the estimate vs. what is free. |
| Context length | `-c` | Tokens per chat. The daemon multiplies by *Parallel chats* so each chat gets the full length. |
| Batch / Micro-batch | `-b` / `-ub` | Prompt-processing speed vs. memory. |
| Flash attention | `-fa` | Faster, less memory on supported GPUs. Required for a quantized V cache (turned on for you). |
| KV cache quantization | `-ctk` / `-ctv` | `q8_0` halves, `q4_0` quarters the conversation memory, letting you fit more context or layers. |
| Parallel chats | `-np`, `--cont-batching` | How many chats generate at once. |
| More options | `-t`, `--mlock`, `--no-mmap`, extra args | Threads, pinning, and any other `llama-server` flag. |

The **Server** tab shows the OpenAI-compatible URL (with a copy-paste `curl`), loaded models (with idle countdown and *Eject*), the engine
build and your hardware. The **Logs** tab streams the engine's output, which is the first place to look if a model won't load.
For Ollama models the drawer offers the options Ollama accepts per request (context, GPU layers, batch).

### Split view

The split button in the top bar shows two panes, each with its own model. One prompt goes to both and both answer at the same time (two
models are loaded concurrently up to *Models kept loaded at once*). Each pane keeps its own history; stats (tokens/s, time to first token)
are shown per pane. Closing split view drops pane B.

### Math and rich replies

- LaTeX via KaTeX, rendered **while streaming**: `$x^2$`, `$$…$$`, `\(…\)`, `\[…\]`, and bare `\begin{align}…\end{align}`,
  `pmatrix`, `cases`, … Fenced `latex` / `math` blocks too. Dollar amounts like "$5 and $10" stay text; code is never parsed as math.
- **Click an equation to copy its LaTeX.** The **Copy** button copies the reply's Markdown source (not garbled rendered text).
- Tables (alignment, math in cells), nested and task lists, syntax-highlighted code with copy buttons, and ` ```mermaid ` diagrams.

### Export

The export button (top bar) saves the chat as **Markdown** (math stays LaTeX, reasoning in `<details>`) or **PDF** (opens the system
print dialog, choose *Save as PDF*; uses a light, print-friendly theme with vector math). Split chats export both panes.

### Models and downloads

**Models** (sidebar, layers icon): *Installed* (load/eject/delete), *Discover* (Hugging Face GGUF search, download by link, pull from
Ollama) and *Downloads*. Downloads run in the background with speed/ETA, resume after interruptions, and show as a pill in the sidebar.
Set `HF_TOKEN` in the daemon's environment for gated repositories.

### Voice input

- Uses **on-device Whisper** (via [tauri-plugin-stt](https://github.com/brenogonzaga/tauri-plugin-stt)).
- Flow is **push-to-talk**: start → speak → stop → transcript is inserted into the input.
- First use downloads the `tiny` model (~75 MB) into the app data directory; later use is offline.
- Grant microphone permission when the OS prompts you.
- Works on Windows, macOS, and Linux.

### Attachments

All attachment processing is asynchronous with a progress chip per file (cancel with ×); **Send** waits until files are ready.

- **Images** are resized (max side 1280 px), converted to JPEG, and sent as OpenAI image parts. The model must support vision.
- **Text files** up to 1 MB are attached to the chat.
- **Word (`.docx`)** — text extracted in a Web Worker (up to 20 MB; ~200k characters).
- **PDFs**: embedded text via PDF.js; pages **without** a text layer are OCR'd with Tesseract.js (only those pages, one reused worker).
  First OCR downloads language data (needs internet once). Limits: 40 MB, first 25 pages, ~100k characters.
- Attached documents live in the chat's system context once, so follow-up questions still see them without paying for them twice.

## Configuration

- **Settings → Performance**: idle-unload timeout, warm-up, how many models stay loaded.
- **Settings → Engines**: the daemon address (default `http://127.0.0.1:11500`) and the Ollama address (default `http://localhost:11434`).
- Settings and chat history are stored locally (browser storage); engine config is in `~/.llamadesk/config.json`.

## Project structure

```
LLamaDesk/
├── src/                      Frontend (plain HTML/CSS/JS, no build step)
│   ├── index.html, style.css
│   ├── app.js                Chat UI: panes/split view, sending, sidebar, settings, updater
│   ├── core.js               Shared state, storage, toasts, icons
│   ├── render.js             Markdown + LaTeX renderer (incremental, streaming-safe)
│   ├── client.js             Engine (OpenAI + admin API) and Ollama clients, SSE/NDJSON
│   ├── files.js, workers/    Async PDF / DOCX / OCR / image pipeline
│   ├── dev.js                Developer-mode advanced settings drawer
│   ├── library.js            Models, Hugging Face discovery, downloads
│   ├── exporter.js           Markdown / PDF export
│   └── vendor/               KaTeX, Mermaid, PDF.js, Tesseract.js, Mammoth (bundled, offline)
├── daemon/                   Rust engine daemon (llamadesk-daemon)
│   └── src/                  main · runtime (lifecycle) · openai · admin · downloads · engine
│                             · models · gguf · estimate · hardware · config · state · util
├── src-tauri/                Tauri shell: starts/stops the daemon, native save dialog, updater
├── scripts/build-daemon.mjs  Builds the daemon as a Tauri sidecar
├── tests/                    Unit, client, and end-to-end tests + mock engine (see below)
├── docs/API.md               Engine API reference
└── .github/workflows/        Release automation
```

## Development and tests

```bash
npm test                      # renderer + client unit tests (Node ≥ 20, no dependencies)
python3 tests/e2e.py          # full UI test in headless Chromium against the mock engine
                              #   (pip install playwright reportlab python-docx pillow; playwright install chromium)
npm run daemon:test           # Rust unit tests: GGUF parsing, VRAM estimate, flag builder, asset picker, …
```

`tests/mock-server.mjs` (`npm run mock`) is a stand-in for the daemon and Ollama; it follows [docs/API.md](docs/API.md).

## Releasing (GitHub Actions)

Releases are built automatically for **Windows** and **Linux** via GitHub Actions.

### Create a new release

1. Update the version in:
   - `package.json`
   - `src-tauri/tauri.conf.json`
2. Commit and push to `main`.
3. Create and push a version tag:

```bash
git tag v0.3.0
git push origin v0.2.0
```

The workflow will:

- Install Linux build deps (including `libasound2-dev` and `cmake` for STT)
- Build the engine daemon and bundle it as a sidecar next to the app
- Build Windows (`.msi` / `.exe`) and Linux (`.AppImage` / `.deb`) installers
- Create a GitHub Release and attach the installers

You can also trigger the workflow manually from the **Actions** tab → **Release** → **Run workflow**.

## Troubleshooting

- **"No engine is running"**: the app couldn't start `llamadesk-daemon`. In development run `npm run daemon:build` first. Or start it
  yourself (`npm run daemon`); the app will connect to it.
- **"LLamaDesk needs the llama.cpp engine"**: press *Install engine* (Models → Installed), or point **Settings → Engines → llama.cpp location**
  at your own `llama-server` (file or folder), or start the daemon with `--llama-server`. The installer looks through the most recent llama.cpp
  releases for the newest one that has a build for your platform, so it doesn't depend on which release GitHub marks as "latest".
- **A model fails to load**: open Developer mode → **Logs**. Usually it is out of memory: lower *Context length* or *Parallel chats*, set
  the KV cache to `q8_0`, or reduce GPU layers (the meter turns red when the estimate exceeds free VRAM).
- **Ollama models don't run in the engine**: the engine can only run models llama.cpp supports. Very new architectures that Ollama
  implements itself may fail to load. Use them through the Ollama entry in the model picker instead.
- **Slow on an NVIDIA GPU**: the default Windows build uses Vulkan. Install the CUDA build (`POST /api/engine/install {"variant":"cuda"}`) for the best speed.
- **PDF export**: choose "Save as PDF" in the print dialog. (macOS WebViews may not show a print dialog; use Markdown export there.)
- **OCR never finishes offline**: the first OCR run downloads language data from a CDN; connect once to cache it.
- **Port 11500 in use**: another daemon is running (the app will use it), or change the port in Settings → Engines and start the daemon with `--port`.

## Privacy

The app talks only to the engine at the address you configure (and to Ollama if you use it). The engine reaches the internet only when you
ask it to: Hugging Face (model search and downloads), GitHub (llama.cpp engine download; app updates), and the Tesseract language-data CDN
for the first OCR. Voice models are downloaded from Hugging Face once and then used offline. No analytics, no tracking. All chats stay on
your machine. Browsers can't use the engine from other websites (see the security model in [docs/API.md](docs/API.md)).

## Contributing

Contributions are welcome.

1. Fork the repository and create a branch.
2. Run `npm test` and `python3 tests/e2e.py` (and `npm run daemon:test` if you touched the daemon). Test on at least one desktop platform.
3. Open a pull request describing the change.

Bug reports and feature ideas are appreciated. Please include your OS, GPU, the llama.cpp version (Developer mode → Server), the model, and the engine log.

## Auto-updates

llamaDesk can update itself from [GitHub Releases](https://github.com/Nsoro-Allan/LLamaDesk/releases).

### How it works

1. On launch (and from **Settings → Check for updates**), the app requests `latest.json` from the latest GitHub Release.
2. If a newer version exists, the user is prompted to **Download & install**.
3. The installer is signature-checked with the public key in `src-tauri/tauri.conf.json`, then applied; the app restarts.

### Maintainers: signing keys (required) (On Linux)

Updates **must** be signed. Generate a keypair once:

```bash
npm run tauri signer generate -w ~/.tauri/llamadesk.key
```

- Put the **public** key string into `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`.
- Store the **private** key in the GitHub repo secret `TAURI_SIGNING_PRIVATE_KEY` (full key contents).
- If you set a password on the key, also set `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

The release workflow already passes these secrets into `tauri-action` and uploads updater artifacts (`.sig` files + `latest.json`).

### Publishing a new update

1. Bump `version` in `package.json` and `src-tauri/tauri.conf.json` (and `Cargo.toml` if you keep them in sync).
2. Commit, tag, and push:

```bash
git tag v0.1.2
git push origin v0.1.2
```

3. Wait for the **Release** workflow to finish. Users on a signed build can then update in-app.

## License

Released under the [MIT License](LICENSE).
