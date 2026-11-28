# LLamaDesk engine API

The engine daemon (`llamadesk-daemon`) listens on `http://127.0.0.1:11500` by default. It exposes two APIs:

* **OpenAI-compatible** (`/v1/...`) — drop-in for any tool that accepts a custom OpenAI base URL.
* **Management** (`/api/...`) — what the desktop app uses; handy for scripting too.

`tests/mock-server.mjs` implements the same management contract (used for UI development and tests), so this document
is checked against running code.

## Security model

* Binds to `127.0.0.1` unless you pass `--host`. A request whose `Host` is not localhost is rejected while bound to loopback
  (blocks DNS-rebinding), and browser requests are only accepted from the desktop app (`tauri://localhost`) or localhost pages.
  Extra origins: `LLAMADESK_ALLOWED_ORIGINS=https://my.app,http://192.168.1.5:3000`.
* `--api-key KEY` (or `LLAMADESK_API_KEY`, or Settings → Developer mode) requires `Authorization: Bearer KEY` (or `x-api-key`)
  on everything except `/api/health`. **Always set a key when listening on a non-loopback address.**
* Errors use the OpenAI shape: `{"error": {"message": "...", "type": "llamadesk_error", "code": 404}}`.

## OpenAI-compatible endpoints

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/models` | Installed models; `meta.loaded` says whether one is in memory. |
| POST | `/v1/chat/completions` | Streaming (`"stream": true`) and non-streaming. Tools, `response_format`, images (`image_url` parts, needs a vision model) are passed to llama.cpp. |
| POST | `/v1/completions` | Raw completion. |
| POST | `/v1/embeddings` | Works if the model was loaded with embeddings enabled (`extra_args: "--embeddings"`). |

* `model` may be the full id (`unsloth/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M`), the file name, or any unambiguous fragment. If omitted, the
  loaded model (or the only installed one) is used.
* Models load **on demand**: the first request for an unloaded model waits for the load, concurrent requests share one load.
* Several requests to the same model run **concurrently** (continuous batching via llama.cpp parallel slots, `parallel` setting).
  Requests to different models run in parallel too, up to `max_loaded_models` (least-recently-used idle model is evicted).
* Reasoning models: `reasoning_content` is streamed in `delta.reasoning_content`; send
  `"chat_template_kwargs": {"enable_thinking": false}` to turn thinking off for templates that support it.

```bash
curl http://127.0.0.1:11500/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"Qwen3-8B-Q4_K_M","messages":[{"role":"user","content":"Hello"}],"stream":true}'
```

## Management endpoints

All bodies are JSON.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | `{ok, version, api, uptime_secs, engine:{found, path, version, backend, supports}}` |
| GET | `/api/hardware` | `{cpu, ram, gpus:[{name, backend, vram_total, vram_free}], unified_memory}` |
| GET | `/api/status` | `{loaded:[…], downloads:[…], settings}` — loaded models include `state` (`loading`/`ready`/`error`), `active_requests`, `idle_secs_left`, `applied_ngl`, `settings` |
| GET / PUT | `/api/settings` | Daemon settings (partial `PUT` merges). See below. |
| GET | `/api/models` | `{models_dir, models:[{id, name, size, quant, arch, context_length, block_count, vision, thinking, loaded, state, settings, source}]}` |
| DELETE | `/api/models` | `{model}` — deletes a local model's files (Ollama models are refused). |
| POST | `/api/models/load` | `{model, settings?, save?}` → `202`. `settings` (partial) forces a reload with those values; `save` stores them for next time. Follow progress on `/api/events`. |
| POST | `/api/models/unload` | `{model}` or `{model: "all"}` |
| POST | `/api/models/estimate` | `{model, settings?}` → VRAM/RAM estimate and the suggested `-ngl` (below) |
| PUT | `/api/models/settings` | `{model, settings}` — save per-model load settings |
| GET | `/api/events` | Server-sent events: `status` (full snapshot, ~1/s while clients are connected), `download` (one item), `log` |
| GET | `/api/logs?n=200` | Recent engine/daemon log lines |
| GET | `/api/engine[?refresh=1]` | llama.cpp detection |
| POST | `/api/engine/install` | `{variant?: "cpu"|"vulkan"|"cuda"}` — downloads the llama.cpp release for this OS (shows up as a download) |
| GET / POST | `/api/downloads` | List / start. Start with `{repo, file}` (Hugging Face) or `{url, filename?}`. Split GGUFs (`-00001-of-0000N`) fetch every shard. |
| POST | `/api/downloads/{pause,resume,cancel,clear}` | `{id}` |
| GET | `/api/hf/search?q=` | Search GGUF repos (sorted by downloads) |
| GET | `/api/hf/files?repo=owner/name` | GGUF files in a repo, with sizes and quant |
| POST | `/api/shutdown` | Unload everything and exit |

### Load settings

| Field | Default | llama-server flag | Notes |
|---|---|---|---|
| `n_gpu_layers` | `-1` | `-ngl` | `-1` = automatic from free VRAM at load time |
| `ctx_size` | `8192` | `-c` | **Per chat.** The daemon passes `ctx_size × parallel` so every slot gets the full length |
| `batch_size` | `2048` | `-b` | |
| `ubatch_size` | `512` | `-ub` | clamped ≤ `batch_size` |
| `flash_attn` | `"auto"` | `-fa` | `auto` / `on` / `off`. A quantized V cache forces it on. Syntax adapts to the llama.cpp version |
| `cache_type_k` / `cache_type_v` | `"f16"` | `-ctk` / `-ctv` | `f16`, `q8_0`, `q5_1`, `q5_0`, `q4_1`, `q4_0`, … |
| `parallel` | `2` | `-np` + `--cont-batching` | concurrent chats per model |
| `threads` | `0` | `-t` | `0` = automatic |
| `mlock`, `no_mmap` | `false` | `--mlock`, `--no-mmap` | |
| `extra_args` | `""` | appended verbatim | e.g. `--n-cpu-moe 12` |

### Daemon settings

`idle_timeout_secs` (default 600; `0` = never unload), `warmup` (tiny background prompt after loading), `max_loaded_models` (default 2),
`models_dir`, `extra_model_dirs`, `llama_server_path`, `api_key`, `scan_ollama` (list models already downloaded by Ollama), `default_settings`.
The API key is never echoed back by `GET /api/settings`.

### VRAM estimate

`POST /api/models/estimate` models weights (94% spread over layers, 6% output head), the KV cache (`ctx × parallel` tokens, at the chosen
K/V quantization) and a compute buffer proportional to the micro-batch, against the GPU with the most free VRAM, keeping a 10% margin.
`suggested_ngl` is what "Auto" uses at load time. It is an estimate: real usage varies by architecture and backend.
