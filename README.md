# PoolMind

**QVAC puts AI on your own device. PoolMind lets a room of ordinary laptops pool together and run a bigger model than any of them could run alone, split layer by layer across the machines, with no cloud and no server.**

Built at GreatUniHack 2026 for the Tether track, "Be your own datacenter".

International students at the University of Manchester sit through fast lectures in their second language. Recordings and slides often can't be uploaded to cloud AI for privacy or IP reasons, and a single student laptop can only run a small, weak model. With PoolMind:

- **On each laptop:** live captions, translation and quick answers about the lecture. Everything runs on that laptop through `@qvac/sdk`.
- **Hard questions:** classmates' laptops pool together and run a bigger model whose layers are split across them, peer to peer.
- **If the pool breaks:** every laptop keeps working on its own and says so.

## What it does

| Feature | How | Runs on |
|---|---|---|
| Live captions | Browser mic → 16 kHz PCM, split at pauses → QVAC Whisper (`WHISPER_EN_BASE_Q8_0`) | this laptop |
| Translation | QVAC Bergamot, English → 14 languages, fully offline | this laptop |
| Notes search (RAG) | QVAC EmbeddingGemma 300M embeddings; the most similar transcript segments go into the prompt | this laptop |
| **Quick** answers | QVAC Llama 3.2 1B | this laptop |
| **Deep** answers | Qwen3 8B split by layer across 3 laptops (QVAC's llama.cpp RPC backend) | the pool |
| Automatic fallback | Pool down, erroring or slow → the local model answers, with a "Pool unavailable — answered locally" banner | this laptop |
| Model download | QVAC model registry (Hypercore-backed, peer to peer) | once, before going offline |

## Architecture

```text
 Every student laptop: npm start  (Express + UI on http://localhost:3000)
 ┌──────────────────────────────────────────────────────────────┐
 │ QVAC (@qvac/sdk): Whisper STT · Bergamot translation ·        │
 │                   EmbeddingGemma RAG · Llama 3.2 1B           │
 │ Router: Quick → local     Deep → pool (fallback → local)      │
 └──────────────────────────────────────────────────────────────┘
                 │ Deep: OpenAI-compatible HTTP (/v1/chat/completions)
                 ▼
 Laptop A: npm run pool   (server/pool-host.js, :8080)
   QVAC loadModel with rpc-servers + split-mode "layer"
   ├─ MTL0  (A's own GPU)   layers  0–12
   ├─ RPC0  → Laptop B      layers 13–24       npm run worker
   └─ RPC1  → Laptop C      layers 25–35 + out npm run worker
   Activations for every token flow A → B → C.
   Transport: LAN TCP, with workers found on a Hyperswarm topic,
              or a hypertele tunnel over Hyperswarm (encrypted, authenticated)
```

- **Worker** ([scripts/start_worker.js](scripts/start_worker.js)): QVAC's in-process GGML RPC server (`startRpcServer`) exposes only the GPU. It is announced on a Hyperswarm topic, and a heartbeat runs on RPC port + 1.
- **Pool host** ([server/pool-host.js](server/pool-host.js)): finds workers (`discoverRpcServers`, or a static/tunnelled list) and loads the model across its own GPU plus the workers' GPUs. It serves `/v1/chat/completions` and `/pool/status`, both behind a bearer token derived from `POOL_SECRET`. On a backend failure (a dead worker, a broken RPC link, a stalled generation) it exits, and [scripts/start_pool.sh](scripts/start_pool.sh) restarts it, so it re-discovers and loads again. A bad request gets an HTTP 400 and does not restart anything.
- **App** ([server/index.js](server/index.js)): local QVAC features ([server/qvac.js](server/qvac.js), [server/rag.js](server/rag.js)), the pool client with 2 s health polling ([server/pool.js](server/pool.js)), Quick/Deep routing with fallback ([server/router.js](server/router.js)), and the UI ([web/](web/)).
- **`POOL_SECRET`** (in `.env`, the same on every laptop) ties it together: the apps derive the pool host's API token from it (`sha256("api:" + secret)`), workers and the host derive a private Hyperswarm topic from it, and the tunnel derives its keys from it.

## Setup

Requirements: Node.js ≥ 22.9 (for `--env-file-if-exists`), macOS (Metal) or Linux/Windows with Vulkan, and about 2 GB free disk per laptop (about 7 GB on the pool host). The models are prebuilt by QVAC, so nothing needs compiling.

```bash
npm install
cp .env.example .env               # on ONE laptop: set POOL_SECRET=$(openssl rand -hex 24),
                                   # then copy that same .env to all three laptops
npm run setup                      # downloads local models (+ Spanish); add -- --langs es,zh,fr for more
npm run setup -- --pool            # pool host only: also downloads Qwen3 8B (~5 GB)
```

All npm scripts and `scripts/start_*.sh` load `.env` themselves (`node --env-file-if-exists=.env`); variables set on the command line win. `config/pool.json` is optional (copy it from `config/pool.example.json` to change the split, port or topic). While its `topic` still contains `change-me`, the Hyperswarm topic is derived from `POOL_SECRET`. With neither a secret nor a unique topic, workers refuse to announce and the pool host refuses to discover.

After setup, everything works with Wi-Fi off.

## Running

**Every laptop:**

```bash
npm start                          # http://localhost:3000
```

Laptops other than the pool host point at it, e.g. `POOL_URL=http://<laptop-A-ip>:8080 npm start`, or put `POOL_URL` in `.env`. Every app needs the same `POOL_SECRET` as the pool host; a mismatch shows up as "pool rejected our token". Without a secret the pool host warns that anyone on the network can use its endpoint.

**Option 1: team hotspot (LAN TCP, workers found over Hyperswarm).** ⚠ `rpc-server` has no authentication, so use this only on your own hotspot, never on venue Wi-Fi. The pool host ignores announced workers whose address is not private (10.x, 172.16–31.x, 192.168.x).

```bash
# Laptops B and C
npm run worker -- --name "Laptop B"     # binds the hotspot IP, port 50052, announces on the topic
# Laptop A
npm run pool                            # waits for 2 workers, then loads Qwen3 8B across 3 GPUs
```

**Option 2: hypertele tunnel over Hyperswarm (encrypted, no LAN exposure, works across networks).**

```bash
# Laptops B and C: RPC server on loopback only, then tunnel it
npm run worker -- --host 127.0.0.1 --no-announce --name laptop-b
bash scripts/tunnel.sh worker laptop-b
# Laptop A
bash scripts/tunnel.sh host laptop-b laptop-c       # prints the start command, e.g.:
POOL_TRANSPORT='Hyperswarm tunnel (encrypted)' POOL_SERVERS=127.0.0.1:51000,127.0.0.1:51010 bash scripts/start_pool.sh
```

The tunnel keys are derived from `POOL_SECRET` plus the worker name, so nobody types an IP address or a public key. Only laptops that know the secret can reach a worker. The tunnel refuses to start unless the secret is at least 32 characters (`openssl rand -hex 24` gives 48).

**Single-machine rehearsal** (how this was developed; nothing is exposed):

```bash
bash scripts/start_worker.sh --host 127.0.0.1 --port 50052 --no-announce --name "Laptop B"
bash scripts/start_worker.sh --host 127.0.0.1 --port 50062 --no-announce --name "Laptop C"
POOL_SERVERS=127.0.0.1:50052,127.0.0.1:50062 POOL_BIND=127.0.0.1 npm run pool
npm start
```

Useful environment variables: `POOL_SECRET` (required in practice, see Setup), `POOL_URL`, `POOL_MODEL` (`qwen3-8b` default, `qwen3-4b`, `qwen3.6-27b`, or `llama-1b` for quick tests), `POOL_TOPIC`, `POOL_MIN_WORKERS`, `POOL_HOST_DEVICE` (`MTL0`, `Vulkan0`, or `none`), `POOL_FIRST_TOKEN_MS` (default 15000), `POOL_TOTAL_MS` (default 150000), `POOL_STALL_MS` (default 30000), `POOL_LOAD_TIMEOUT_MS` (default 600000), and `LANG_TARGET`.

Smoke test of the local QVAC features (uses macOS `say` to make test speech): `npm run smoke`.

## Demo script (3 min)

1. **Problem (20 s):** international students, fast lectures, recordings that can't go to cloud AI.
2. **Offline proof (10 s):** turn Wi-Fi off. The badge switches to "Offline · no internet".
3. **Local QVAC (40 s):** press Record and speak. Captions appear, with the translation beside them. Ask a Quick question; it's answered by the 1B model on this laptop (label plus tok/s).
4. **The pool (50 s):** ask a hard question, e.g. "Why is the gradient with respect to the logits p − y?". Show the weak Quick answer, then Deep: the pool panel shows each laptop holding its slice of layers, and the answer is clearly better.
5. **Resilience (30 s):** kill Laptop C's worker (Ctrl+C) and ask Deep again. It's answered locally with the "Pool unavailable" banner, Laptop C shows as offline, and nothing crashes. Restart C: within about 15 s the pool reloads and Deep comes back, without restarting the app.
6. **Close (20 s):** "QVAC puts AI on your device. PoolMind lets a room of devices run a model none of them could run alone, with no cloud and no server."

Backup when no microphone is available: "Add notes or an audio file instead" accepts pasted notes or an audio file, which goes through the same Whisper pipeline.

## Measured numbers

All measured on one MacBook Pro (M3 Max, 36 GB), with the two "worker laptops" running as separate processes on the same machine. These numbers show the pipeline works; they do not predict real-network speed. Re-measure on the hotspot.

| What | Result |
|---|---|
| Whisper base.en | 7.5 s of speech transcribed in 0.22 s |
| Llama 3.2 1B (Quick) | 95–225 tok/s, first token about 0.1 s |
| Qwen3 8B split 3 ways, direct TCP | 34–43 tok/s, first token 0.3–1.1 s, load 8 s (cached) |
| Qwen3 8B split 3 ways, hypertele tunnel | 22–30 tok/s, first token 0.5–0.9 s, load 47 s |
| Worker killed → app falls back | next Deep question answered locally right away; pool down within 2–4 s (measured before the host waited for 3 missed heartbeats; expect a few seconds more now) |
| Worker back → Deep from the pool again | about 13 s, app not restarted |

## Decisions

Choices made while building, where the project guide left room:

- **The pool uses QVAC's own RPC support instead of a hand-built llama.cpp.** `@qvac/sdk` 0.23 ships `startRpcServer`, `discoverRpcServers` and `loadModel({ 'rpc-servers', devices, 'split-mode': 'layer', 'tensor-split' })`, all on QVAC Fabric (its llama.cpp fork). So there is no `build_llamacpp.sh`, no `llama-server` and no `rpc-server` binary. The layer split, the worker discovery over Hyperswarm and all on-device AI are QVAC features. The 14:30 fallback (delegated inference) was not needed.
- **The pool host is a separate process.** A native abort inside the RPC client (for example a worker vanishing mid-token) kills its QVAC worker process. Keeping the pool in `server/pool-host.js` means that crash never takes down the laptop's local captions and Quick answers. `start_pool.sh` restarts the host, and it re-discovers whoever is still online.
- **Workers expose only their GPU** (`device: 'MTL0'` / `'Vulkan0'`). By default the RPC server also offers a CPU "BLAS" device. Layers placed there abort the worker (`ggml_backend_blas_graph_compute: unsupported op RMS_NORM`).
- **Liveness uses a heartbeat on RPC port + 1, not a probe of the RPC port.** The RPC server serves one client at a time, so probe connections pile up in its backlog while the host is connected, and the worker looks dead. The host checks every 2 s (2.5 s timeout) and declares a worker lost after 3 misses in a row, so one slow reply over the tunnel doesn't tear the pool down; this also runs while the model is loading, and a load that takes over 10 minutes (`POOL_LOAD_TIMEOUT_MS`) restarts the host. Workers also exit if their own QVAC process dies, so a crashed RPC server never looks healthy.
- **The pool host holds a slice too** (`hostDevice: MTL0`). Three laptops means three slices, not two.
- **Equal split (`1,1,1`) by default.** Override with `"split": [2,1,1]` in `config/pool.json` (one weight per device: host first, then workers in URL order). Layer ranges in the UI are computed exactly as llama.cpp assigns them: `n_layer + 1` slots including the output layer, cut at the cumulative split fractions.
- **Pool model: Qwen3 8B Q4_K_M (5 GB).** It's the largest model that still downloads in minutes on hackathon Wi-Fi, and it's tight-to-impossible on an 8 GB student laptop on its own. `POOL_MODEL=qwen3.6-27b` (17.6 GB) is the "nobody here could run this alone" option if three 16 GB laptops are available. Qwen3's thinking is turned off with `/no_think` for interactive latency.
- **Translation is English → X with Bergamot**, not the LLM. It's fast, offline and per-language (about 20–40 MB each). 14 targets are wired up, and each downloads on first selection (do this before going offline).
- **The mic is segmented at pauses** with a simple energy detector (100 ms frames, adaptive noise floor), cutting at about 600 ms of silence or 10 s of speech. Each chunk is one Whisper call, so captions appear in sentence-sized pieces and words aren't cut in half. Uploaded audio files go through the same segmenter.
- **RAG:** a transcript up to 2,500 characters goes into the prompt whole. Beyond that, the top 5 segments by embedding cosine similarity plus the latest segment. The segments used are highlighted in the captions.
- **Timeouts:** Deep gives up and falls back if there is no first token in 15 s or no full answer in 150 s. (The guide suggested 10 s and 60 s; prompt processing across laptops on hotspot Wi-Fi needs the margin.) After a failed Deep request the app stays on the local model for 30 s before trying the pool again, instead of waiting out the timeout on every question. The pool host restarts itself if a generation stalls for 30 s.
- **Answers and inputs are capped** (450 tokens local, 700 pool; questions cut to 1,500 characters; pool prompts over 24,000 characters or malformed messages get HTTP 400) so one question can't hold the shared pool for minutes. If a client disconnects or times out, its generation is cancelled, and queued requests from clients that have gone are skipped.
- **The Offline badge** is a real check: a bare TCP connect to 1.1.1.1:443 every 10 s (no data is sent). It says "Offline · no internet" or "Internet on · not used for AI". No AI request ever leaves the laptop or the pool.
- **The app binds to 127.0.0.1** and rejects cross-origin POSTs and non-localhost `Host` headers, so another website open in the same browser can't drive it (CSRF / DNS rebinding). The pool host binds to 0.0.0.0:8080 so classmates' apps can reach it on the hotspot (`POOL_BIND=127.0.0.1` restricts it), and requires the `POOL_SECRET`-derived bearer token.

## Honest limitations

- **Splitting layers lets a group of laptops fit a bigger model. It does not make a single answer faster:** layers still run one after another, and every token crosses the network. Deep answers are slower than Quick ones.
- If a pool laptop leaves, the pool stops. The host then restarts and waits for `minWorkers` workers again (default 2), while every app keeps working through the local fallback. Lowering `POOL_MIN_WORKERS` to 1 makes the host re-split across whoever is left, which works but hasn't been rehearsed.
- **Not yet verified:** Hyperswarm topic discovery between real laptops. QVAC refuses to advertise a loopback address, so it can only be tested on the hotspot. The tunnel and the static `POOL_SERVERS` paths were tested on one machine.
- `rpc-server` is unauthenticated. On the LAN path it must stay on a private hotspot. The hypertele tunnel is the fix: RPC on loopback, access gated by `POOL_SECRET`.
- **Tunnel restart quirk (found in testing):** when a pool host connected through the tunnel dies, the worker-side tunnel can keep the RPC server's single client slot occupied, so the next model load hangs. Workaround: restart that worker *and* its `tunnel.sh worker` process.
- The tunnel passes its derived seeds to hypertele on the command line, so other users on the same laptop can see them in `ps`.
- Transcription and translation quality is limited by the small on-device models (Whisper base, Bergamot).
- One generation at a time on the pool: concurrent Deep questions queue.

## Checks before the demo

- [ ] With Wi-Fi off: captions, translation and Quick answers work on every laptop.
- [ ] Deep answers stream from the pool, with all three laptops showing a layer range.
- [ ] Killing one worker mid-session gives the local fallback with the banner; the worker shows as offline.
- [ ] Restarting the worker brings Deep back without restarting the app.
- [ ] Token rates are measured and shown, not invented.
- [ ] Browser network tab: only `localhost:3000` requests.

## Repository layout

```text
server/   index.js (app) · qvac.js · rag.js · pool.js · router.js · pool-host.js · models.js · poolConfig.js
web/      index.html · app.js · style.css
config/   pool.example.json
scripts/  setup_models.js · smoke_local.js · start_worker.{js,sh} · start_pool.sh · tunnel.{js,sh}
qvac/     worker.entry.mjs: QVAC worker with only the plugins we use, plus the RPC server provider
```

## Team

| Owner | Area |
|---|---|
| Developer A | QVAC: STT, translation, local LLM, embeddings/RAG |
| Developer B | QVAC RPC pool across laptops, hypertele tunnel |
| Developer C | Express backend, router and fallback, UI, demo script |
