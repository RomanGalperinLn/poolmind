# PoolMind

**A capable LLM needs more memory than any one student laptop has. PoolMind splits one large model layer by layer across several laptops, so together they run a model none of them can run alone, privately, with no cloud and no server. QVAC runs on every laptop as the local fallback, so if the pool breaks, each laptop keeps working on its own.**

Built at GreatUniHack 2026 for the Tether track, "Be your own datacenter". Our setup: two MacBooks (Apple Silicon, Metal) on our own phone hotspot, called Laptop 1 and Laptop 2 below.

| Laptop | Role | Hardware | Pool device |
|---|---|---|---|
| Laptop 1 (MacBook Pro M5) | Pool host + coordinator + app (holds the first slice) | 24 GB unified memory | Metal (`MTL0`) |
| Laptop 2 | Worker + app (holds the second slice) | RAM unknown: **check it** (Apple menu  → About This Mac) | Metal (`MTL0`) |

A Windows laptop (CUDA or CPU) can also join as a worker, but it isn't used at the demo; see [Optional: adding a Windows laptop](#optional-adding-a-windows-laptop).

The UI has two parts:

- **Chat.** *Quick* answers come from this laptop's QVAC model (Llama 3.2 1B). *Deep* answers come from the pool (Qwen3-30B-A3B split across both laptops). If the pool is down, Deep is answered locally and says so.
- **Pool dashboard.** A layer map coloured per laptop; one card per laptop (online/offline, backend Metal/CUDA/CPU, layers held, measured slice memory, usable memory); "Does it fit?" bars comparing the model size with each laptop's usable memory; the last Deep answer's tok/s and time to first token; and an Offline badge.

## Tether track criteria

| Criterion | What PoolMind does |
|---|---|
| **Problem & impact** | Good models need about 16–20 GB just for their weights, and most student laptops have 8–16 GB. Cloud AI isn't an option for private notes, unpublished work or exam prep under data rules. PoolMind lets a group pool the laptops they already own and run a model none of them can run alone, with nothing leaving the room. |
| **QVAC implementation** | The QVAC SDK (`@qvac/sdk`) runs the local model on every laptop **and the pool itself**. Workers run QVAC's in-process GGML RPC server (`startRpcServer`). The coordinator finds them with `discoverRpcServers` on a Hyperswarm topic (or a static list), then calls `loadModel` with `rpc-servers`, `devices`, `split-mode: layer` and `tensor-split` to place the model's layers across the laptops. The local Llama 3.2 1B is downloaded peer to peer from the QVAC model registry. |
| **Pears stack** | Workers announce themselves on a Hyperswarm topic derived from the team secret. The optional transport is a hypertele tunnel over Hyperswarm (end-to-end encrypted and authenticated), with keys derived from `POOL_SECRET` and the worker name, so nobody types IP addresses or public keys. |
| **Technical architecture** | One model's layers split across two Apple Silicon laptops (Metal), with a coordinator and a local fallback; Windows (CUDA or CPU) is supported but not used at the demo. The split is automatic: each laptop gets layers in proportion to the memory it can give. A separate, supervised coordinator process means a native crash in the split engine never takes down the app. The local fallback has hard timeouts. The layer map is read from the engine's own load log. A laptop that comes online later can join the running pool and the model is re-split (tested on loopback). |
| **Creativity** | Use QVAC's RPC primitives to turn a few ordinary laptops into one "datacenter" for a single model, instead of each laptop running its own small model. |
| **Design** | Chat plus a live dashboard that shows *why* the pool exists (fit bars), *where* each layer lives (layer map) and *what it costs* (real tok/s and first-token time). Every answer is labelled with where it ran. |
| **Presentation** | A 3-minute demo (below): offline proof, "Laptop 1 can't run it alone", the pool answering across Laptop 1 and Laptop 2, pull the worker out and the app falls back to QVAC on its own, put it back and the pool reloads. |

## How it works

```text
  Laptop 1 — MacBook Pro M5 (24 GB), pool host
  ──────────────────────────────────────────────────────────────────────────────────────
  browser ─► app (npm start, 127.0.0.1:3000) ── Quick / fallback ──► QVAC Llama 3.2 1B (Metal)
               │ Deep
               ▼
  coordinator (npm run pool, :8080)  ◄── HTTP + bearer token ──  app on Laptop 2
    QVAC loadModel, split-mode layer,                             (POOL_URL=http://<laptop1-ip>:8080;
    tensor-split auto (by usable memory)                           Quick / fallback on its own 1B)
    │
    ├─ MTL0 (Metal) ─ slice 1: first layers
    │
    └─ RPC0 ── LAN TCP or hypertele tunnel ──►  Laptop 2 — worker (npm run worker)
                                                QVAC GGML RPC server :50052 · MTL0 · heartbeat :50053
                                                slice 2: last layers + output

  per token: slice 1 on Laptop 1 → hidden state to slice 2 on Laptop 2 → result back to Laptop 1
```

- **The model is split, not copied.** Each laptop holds a contiguous slice of the layers. For every token, Laptop 1 (host) runs its layers and passes the hidden state (activations, a few KB) to Laptop 2, which runs the rest and sends the result back to Laptop 1. With more workers, the hidden state passes through each slice in turn.
- **The split is automatic** (`"split": "auto"`, the default in [config/pool.example.json](config/pool.example.json)). Each laptop gets layers in proportion to the memory it can give ([server/devices.js](server/devices.js), `usableMemory`): on a Mac, the macOS default GPU budget (about 2/3 of RAM up to 32 GB, about 3/4 above; raise it with `sudo sysctl iogpu.wired_limit_mb=<MB>`); with CUDA, the GPU's VRAM from `nvidia-smi`; on CPU, RAM minus about 4 GB for the OS and the app. Workers report this figure in their heartbeat. An array such as `[2, 1]` still gives fixed weights in device order: host first, then the workers by address.
- **The coordinator** ([server/coordinator.js](server/coordinator.js)) runs on Laptop 1 (host). It finds workers (a static/tunnelled `POOL_SERVERS` list, or a Hyperswarm topic), checks each one's heartbeat, loads the model across its own GPU plus the workers' devices, and serves an OpenAI-compatible endpoint. One generation at a time.
- **Workers** ([scripts/start_worker.js](scripts/start_worker.js)) run QVAC's RPC server exposing exactly one device (Metal on a Mac; CUDA or CPU on a PC), plus a heartbeat on RPC port + 1. They download nothing: the coordinator sends each worker its slice of the weights over the network when it loads the model.
- **Fallback.** The app ([server/router.js](server/router.js), [server/pool.js](server/pool.js)) polls the pool every 2 s. If the pool is down, gives no first token in 15 s, takes over 150 s or errors, the question is answered by the local QVAC model with a "Pool unavailable — answered locally" banner. After a failure the app stays local for 30 s before trying the pool again.
- **When a laptop drops out**, the coordinator notices (3 missed heartbeats, or a stalled or failed generation), exits, and is restarted by [scripts/supervise.js](scripts/supervise.js). It then rediscovers whoever is online and waits for at least `minWorkers` (1) workers. With two laptops, Laptop 2 is the only worker, so the coordinator shows "Waiting for laptops: 0 of 1 workers online — waiting for Laptop 2" and loads again as soon as Laptop 2's worker is back. Meanwhile Deep is answered locally on each laptop.
- **Adding a third laptop (join).** While the pool is ready, the coordinator looks for new workers every 10 s (`POOL_JOIN_CHECK_MS`): in static mode, `POOL_SERVERS` entries that aren't loaded yet; in discovery mode, workers announced on the topic. A newcomer must answer two checks in a row, so it is noticed within about 20 s. The coordinator then finishes the running and queued answers (new requests meanwhile get HTTP 503, so the apps answer them locally), shows "*Laptop 3* joined — re-splitting the model across *3* laptops", and restarts to load the model across everyone. Tested on loopback only (re-split within about 13–20 s with the 1B model); joining in discovery mode is untested. Not part of the demo.
- **The layer map is read from the engine, not invented.** During the load, the coordinator subscribes to QVAC's server log and collects the per-device buffer lines (`MTL0_Mapped model buffer size`, `RPC0[…] KV buffer size`, `compute buffer size`). The KV cache is allocated per layer, so each device's share of it gives its layer count, and the buffer sizes give the memory each slice actually uses ("measured" on the card). If those lines are missing, the dashboard falls back to ranges computed from the split and says so ("Layer ranges from the configured split").

## Models

| Role | Model | Size (Q4_K_M) | Source | Notes |
|---|---|---|---|---|
| **Pool, default** (`qwen3-30b-a3b`) | Qwen3-30B-A3B-Instruct-2507 | 18.6 GB | Hugging Face (unsloth GGUF) | Mixture of experts, about 3B parameters active per token, so it's fast for its size. 48 layers. |
| Pool, backup (`qwen2.5-14b`) | Qwen2.5-14B-Instruct | 9.0 GB | Hugging Face (bartowski GGUF) | Fits on one laptop, so **drop the "can't run it alone" claim** if you use it. |
| Pool (`qwen3-8b`) | Qwen3 8B | 5.0 GB | QVAC registry | What most of the measured numbers below use. |
| Pool (`qwen3-4b`) | Qwen3 4B | 2.5 GB | QVAC registry | |
| Pool, test (`llama-1b`) | Llama 3.2 1B | 0.8 GB | QVAC registry | Gets the RPC link working before the big model has downloaded. |
| **Local** (Quick + fallback) | Llama 3.2 1B Instruct Q4_0 | 0.8 GB | QVAC registry (P2P) | Runs on every laptop. |

**Why the 30B needs the pool.** Qwen3-30B-A3B is 18.6 GB of weights. Laptop 1 (MacBook Pro M5, 24 GB) has a default GPU budget of about 16 GB (2/3 of 24 GB), so it cannot hold it alone. Laptop 2's budget is about 2/3 of its RAM if it has 32 GB or less, about 3/4 above. The pair needs roughly 20+ GB of combined budget (weights plus KV cache plus compute buffers). What that means depends on Laptop 2's RAM, so **check it** before the pitch:

| Laptop 2 RAM | Its budget | Combined with Laptop 1 (~16 GB) | What to do |
|---|---|---|---|
| 8 GB | ~5.3 GB | ~21 GB | Tight. Use the backup, Qwen2.5-14B (9 GB), and drop the "neither can run it alone" claim. |
| 16 GB | ~10.7 GB | ~26.7 GB | Comfortable. Neither laptop can hold the 30B alone; together they can. |
| 32 GB or more | ~21 GB or more | 37 GB or more | Fits, but Laptop 2 could hold the 30B on its own. Phrase the claim as "Laptop 1 can't run it alone". |

**How the layers are placed.** llama.cpp places the 48 layers plus the output layer ($n+1 = 49$ slots) by cumulative split fraction: with weights $w_1, \dots, w_k$ (host first), slot $i$ goes to the first laptop $d$ with $i/49 < \sum_{j \le d} w_j / \sum_j w_j$. With `"split": "auto"`, $w_j$ is laptop $j$'s usable memory in GB, so a laptop with twice the memory gets about twice the layers.

Worked example, **computed, not measured**: Laptop 1 (24 GB, budget 16.0 GB) + Laptop 2 with 16 GB (budget 10.7 GB). The weights are $16 : 10.7$, so the host's fraction is $16 / 26.7 \approx 0.599$, and slot $i$ goes to Laptop 1 if $i/49 < 0.599$, i.e. $i \le 29$:

| Laptop | Layers (computed) | Share of the 49 slots | Slice of the 18.6 GB weights (computed) |
|---|---|---|---|
| Laptop 1 (Metal) | 0–29 (30 layers) | ≈ 61 % | ≈ 11.1 GB of a ~16 GB budget |
| Laptop 2 (Metal, RPC) | 30–47 + output (18 layers + output) | ≈ 39 % | ≈ 7.5 GB of a ~10.7 GB budget |

(With an 8 GB Laptop 2 the same rule gives 0–36 / 37–47 + output, and a ≈ 4.6 GB slice on a ~5.3 GB budget, which is why it's tight.)

Measured 2-laptop example (one M3 Max, worker as a separate local process over loopback, fixed split `[2, 1]`): slot $i$ goes to the host if $i/49 < 2/3$, i.e. $i \le 32$, and the engine's load log agrees:

| Laptop | Layers (from the engine log) | Slice memory, measured |
|---|---|---|
| Host (Metal) | 0–32 (33 layers) | 12.06 GB |
| Worker | 33–47 + output (15 layers + output) | 5.97 GB |

On the real laptops, the dashboard shows the ranges and slice sizes read from each load's log. The Laptop 1 + Laptop 2 split of the 30B over Wi-Fi hasn't been measured yet (see [Measured numbers](#measured-numbers)).

**Choosing a model:** set `POOL_MODEL` on Laptop 1 (host), both for the download and for the coordinator:

```bash
POOL_MODEL=qwen2.5-14b npm run setup -- --pool    # download the backup
POOL_MODEL=qwen2.5-14b npm run pool               # run it
```

The macOS GPU budget can be raised (until reboot) with `sudo sysctl iogpu.wired_limit_mb=<MB>`. The dashboard's "usable memory" for a Mac, and so its share under the auto split, assumes the default budget.

## Setup

Both laptops: Node.js ≥ 22.9 (for `--env-file-if-exists`), the repo, and `npm install`. Models come prebuilt with QVAC, so nothing is compiled.

Both need a `.env` with **the same** `POOL_SECRET`. Generate it once on Laptop 1 and copy it to Laptop 2:

```bash
openssl rand -hex 24          # → put it in .env as POOL_SECRET=<that value>
```

The secret gives the coordinator's API token (`sha256("api:" + secret)`), the private Hyperswarm topic and the tunnel keys. Without it, workers refuse to announce and the coordinator refuses to discover. The tunnel needs at least 32 characters.

### Laptop 1 (pool host + coordinator + app)

```bash
npm install
# .env: POOL_SECRET=<shared secret>
npm run setup                 # local model (Llama 3.2 1B) from the QVAC registry
npm run setup -- --pool       # also the pool model into QVAC's cache (18.6 GB for the default; do this on good Wi-Fi)
cp config/pool.example.json config/pool.json   # optional: edit hostName, split, minWorkers
```

`config/pool.json` (or the example, if you don't copy it) sets `hostName` ("Laptop 1"), `hostDevice` (`MTL0`), `split` (`"auto"`: weights from each laptop's usable memory; or an array such as `[2, 1]`, one weight per device, host first, then workers by address; an array of the wrong length, or `"auto"` when a laptop reports no usable memory, falls back to an equal split), `minWorkers` (1), `ctxSize` (4096), `workerNames` (RPC URL → display name) and `servers` (a static worker list). While `topic` still contains `change-me`, the real topic is derived from `POOL_SECRET`.

### Laptop 2 (worker + app)

```bash
npm install
# .env: POOL_SECRET=<same secret as Laptop 1>
#       POOL_URL=http://<laptop1-ip>:8080
npm run setup                 # local model only; the worker gets its layers from Laptop 1
```

Check how much RAM it has (Apple menu  → About This Mac): its usable memory, and so its share of the layers, is about 2/3 of that (3/4 above 32 GB). See [Why the 30B needs the pool](#models) for what its RAM means for the demo.

## Running

### LAN mode (team hotspot)

`rpc-server` has no authentication, so use LAN mode only on your own hotspot, never on venue Wi-Fi.

| Where | Command |
|---|---|
| Laptop 2, terminal 1 | `npm run worker -- --name "Laptop 2"` (binds the hotspot IP, RPC port 50052, heartbeat 50053; prints its address) |
| Laptop 2, terminal 2 | `npm start` → http://localhost:3000 (with `POOL_URL=http://<laptop1-ip>:8080` in `.env`) |
| Laptop 1, terminal 1 | `POOL_SERVERS=<laptop2-ip>:50052 npm run pool` (coordinator under the supervisor; waits for Laptop 2, then loads) |
| Laptop 1, terminal 2 | `npm start` → http://localhost:3000 |

Find an IP with `ipconfig getifaddr en0` (or read it from the worker's "serving …" line). **macOS firewall:** the first time, macOS may ask whether to allow incoming network connections for `node`; allow it on **both** laptops (the worker on Laptop 2, the coordinator on Laptop 1).

Without `POOL_SERVERS`, `npm run pool` finds the worker over Hyperswarm instead (it ignores announced workers on non-private addresses). That path is untested between real laptops, so the static list is the default for the demo.

**Adding a third laptop.** List it in `POOL_SERVERS` from the start (`POOL_SERVERS=<laptop2-ip>:50052,<laptop3-ip>:50052`): with `minWorkers` 1 the pool loads with whichever workers are online, and a missing one joins when it appears ("… joined — re-splitting the model across 3 laptops"). Tested on loopback only, with the 1B model (re-split within about 13–20 s); on the hotspot with the 30B the reload takes minutes, because Laptop 1 re-sends each worker its slice. For a Windows laptop, see [Optional: adding a Windows laptop](#optional-adding-a-windows-laptop).

### Tunnel mode (hypertele over Hyperswarm: encrypted, nothing exposed on the LAN)

```bash
# Laptop 2: RPC server on loopback only, then tunnel it
npm run worker -- --host 127.0.0.1 --no-announce --name laptop2
npm run tunnel -- worker laptop2
```

```bash
# Laptop 1: open the tunnel; it prints the start command
npm run tunnel -- host laptop2
# → POOL_TRANSPORT='Hyperswarm tunnel (encrypted)' POOL_SERVERS=127.0.0.1:51000 npm run pool
```

The worker name (`laptop2`) must match on both sides, because the keys are derived from `POOL_SECRET` plus the name.

### Single-machine rehearsal (loopback, nothing exposed)

```bash
npm run worker -- --host 127.0.0.1 --port 50052 --no-announce --name "Laptop 2"
POOL_SERVERS=127.0.0.1:50052 POOL_BIND=127.0.0.1 npm run pool
npm start
```

Add `POOL_MODEL=qwen3-8b` (or `llama-1b`) to rehearse with a model that fits one machine. On one machine the worker reports the same usable memory as the host, so the auto split comes out equal; set `"split": [2, 1]` in `config/pool.json` to rehearse an uneven one. Ctrl+C the worker and start it again to rehearse the resilience step.

### Environment variables

All npm scripts and the `.ps1`/`.sh` wrappers load `.env` themselves; values set on the command line win.

| Variable | Used by | Default | Meaning |
|---|---|---|---|
| `POOL_SECRET` | all | — | Shared team secret: API token, private topic, tunnel keys. Required in practice. |
| `POOL_URL` | app | `poolUrl` in config (`http://127.0.0.1:8080`) | Where the app finds the coordinator. Set it on Laptop 2 (and any other worker laptop). |
| `POOL_MODEL` | coordinator, setup | `qwen3-30b-a3b` | `qwen3-30b-a3b`, `qwen2.5-14b`, `qwen3-8b`, `qwen3-4b`, `llama-1b` |
| `POOL_SERVERS` | coordinator | `servers` in config (empty) | Static worker list `host:port,…`; skips Hyperswarm discovery |
| `POOL_TOPIC` | coordinator, worker | derived from `POOL_SECRET` | Override the Hyperswarm topic |
| `POOL_MIN_WORKERS` | coordinator | `minWorkers` in config (1) | Workers to wait for before loading |
| `POOL_HOST_DEVICE` | coordinator | `hostDevice` in config (`MTL0`) | Host's own slice: `MTL0`, `CUDA0`, `CPU`, or `none` (workers only) |
| `POOL_BIND` | coordinator | `0.0.0.0` | Bind address; `127.0.0.1` for local-only |
| `POOL_PORT` | coordinator | `hostPort` in config (8080) | Coordinator port |
| `POOL_TRANSPORT` | coordinator | `LAN TCP…` | Label shown in the UI (set by the tunnel's printed command) |
| `POOL_FIRST_TOKEN_MS` | app | 15000 | Fall back if no first token by then |
| `POOL_TOTAL_MS` | app | 150000 | Fall back if the answer takes longer |
| `POOL_STALL_MS` | coordinator | 30000 | Restart if a generation produces nothing for this long |
| `POOL_LOAD_TIMEOUT_MS` | coordinator | 600000 | Restart if a model load takes longer |
| `POOL_JOIN_CHECK_MS` | coordinator | 10000 | How often a ready pool looks for new workers to join |
| `WORKER_DEVICE` | worker | auto (`MTL0` / `CUDA0` / `CPU`) | Same as `--device` |
| `WORKER_PORT` | worker | 50052 | RPC port (heartbeat is port + 1); same as `--port` |
| `WORKER_NAME` | worker | hostname | Name on the dashboard; same as `--name` |
| `WORKER_HOST` | worker | hotspot IPv4 | Bind address; same as `--host` |
| `PORT` | app | 3000 | App port |
| `HOST` | app | `127.0.0.1` | App bind address |

### HTTP API

| Service | Endpoint | What |
|---|---|---|
| App (each laptop) | `GET /api/pool` | Dashboard state: pool state, members (backend, layers, slice, usable memory), model, last Deep stats, internet, local model |
| App | `POST /api/chat` | `{ question, mode: "quick" \| "deep", history }` → Server-Sent Events: `meta` (where it runs, fallback reason), `token`, `reset`, `done` (tok/s, first token), `error` |
| Coordinator (Laptop 1) | `GET /pool/status` | Raw pool status |
| Coordinator | `GET /v1/models`, `POST /v1/chat/completions` | OpenAI-compatible (streaming supported); the final chunk carries a `poolmind` object with tok/s, first-token time and laptop names |
| Worker (Laptop 2) | `GET http://<laptop2-ip>:50053/health` | Heartbeat: name, device, usable memory, total RAM |

Every coordinator request needs `Authorization: Bearer <sha256("api:" + POOL_SECRET)>`; a wrong token gets HTTP 401, and the app shows "pool rejected our token".

## Demo script (3 min)

1. **Problem (20 s).** "A capable model needs more memory than any one student laptop has, and our notes and exam prep shouldn't go to a cloud AI."
2. **Offline proof (10 s).** Phone hotspot has no internet / Wi-Fi off: the badge reads "Offline · no internet".
3. **Laptop 1 can't run it alone (30 s).** Dashboard, "Does it fit?": Qwen3-30B is 18.6 GB; Laptop 1's usable memory is ~16 GB (default macOS GPU budget), so its bar doesn't reach the line; Laptop 2's bar shows its own budget (about 2/3 of its RAM). The bars show what each laptop reports, so check them before presenting. If Laptop 2 has 16 GB, say "neither laptop can run it alone; together they can". If it has 32 GB or more, its bar passes the line: say only "Laptop 1 can't run it alone". If it has 8 GB, you're on the 14B backup: skip the claim and show the split instead.
4. **The pool (60 s).** Ask the hard question (paste it exactly):

   ```text
   What does this Python code print?

   x = [1, 2, 3]
   y = x
   y.append(4)
   x = x + [5]
   print(len(x), len(y))
   ```

   The answer is `5 4`: `y` is the same list as `x`, so it gets the 4; `x + [5]` builds a new list. On the Qwen3-30B pool (loopback test), Quick was wrong 3/3 (it said "3 2", "3 4", and once gave no number) and Deep right 3/3 ("5 4"). On the Qwen3 8B pool it was Quick 0/8, Deep 8/8. Backup: *"If 5 machines take 5 minutes to make 5 widgets, how many minutes would it take 100 machines to make 100 widgets?"* (answer 5; Quick 0/8, Deep 8/8 on the 8B pool), but it is weaker on the 30B run, where Quick was accidentally right 1/3, so use the aliasing question and keep the widgets one as the second backup. Re-check once on the real laptops before the pitch.
   Press **Quick** first: the 1B answers fast and gets it wrong. Press **Deep**: the button names "Pool · Laptop 1 + Laptop 2 · Qwen3 30B", the answer streams and is right. Point at the layer map (two coloured slices, one per laptop, read from the engine log) and the real tok/s and first-token time.
5. **Resilience (40 s).** Ctrl+C the worker on Laptop 2. Within about 5 s its card says Offline; the coordinator restarts and waits: "Waiting for laptops: 0 of 1 workers online — waiting for Laptop 2". Ask Deep again: it is answered by QVAC on this laptop, with the banner "Pool unavailable — answered locally". Then restart the worker (`npm run worker -- --name "Laptop 2"`): the coordinator sees it and reloads the pool. On the hotspot this re-sends Laptop 2's slice (~7 GB), so expect minutes: demo only the fallback live and say the reload happens in the background, unless rehearsal shows it is fast.
6. **Close (20 s).** "QVAC puts AI on your laptop. PoolMind lets a few laptops run a model none of them could run alone, with no cloud and no server, and each one still works on its own."

## Measured numbers

All measured on **one MacBook Pro (M3 Max, 36 GB)**, with the "worker laptops" as separate local processes on the same machine over loopback TCP. They show the pipeline works; they do **not** predict two laptops over hotspot Wi-Fi. In particular, Laptop 1 sends the worker its slice over the network on every load (≈6–7.5 GB for the worker's share of the 30B), so the first load and every reload on the real hotspot take minutes, not 21 s.

| What | Result |
|---|---|
| Local Llama 3.2 1B (Quick) | 95–240 tok/s, first token ~0.1 s |
| Qwen3 8B, 2:1 split, host + 1 worker, direct TCP | 42–45 tok/s, first token 0.3–0.8 s, load 7 s (cached) |
| Qwen3 8B, 3 laptops (optional), loopback, direct TCP | 34–44 tok/s |
| Qwen3 8B, 3 laptops (optional), loopback, hypertele tunnel | 22–30 tok/s, load 47 s |
| CPU-device worker, Llama 3.2 1B | ~131 tok/s for a 78-word answer |
| Worker killed → detected | ~5 s (a frozen laptop: ~12–13 s) |
| Worker back → Deep from the pool again | ~8–15 s, app not restarted |
| Worker joins a ready pool → re-split, Llama 3.2 1B | within ~13–20 s, app not restarted |
| **Qwen3-30B-A3B, split 2:1, host + 1 worker, direct TCP** | **64–69 tok/s, first token 0.19–0.21 s, load 21 s (from cache)** |
| Qwen3-30B-A3B layer map (engine log) | host 0–32, worker 33–47 + output; measured slices 12.06 GB and 5.97 GB |
| Qwen3-30B-A3B, demo question | Quick wrong 3/3, Deep right 3/3 |
| Qwen3-30B-A3B, 3 laptops (optional), loopback (auto, equal here) | Joining laptop detected + confirmed in ~20 s, reload 39 s (join → ready 60 s); engine-log layer map 0–16 / 17–32 / 33–47 + out; measured slices 6.46 / 5.70 / 5.97 GB; 62 tok/s, first token 0.64 s |
| Qwen3-30B-A3B, 3 laptops (optional), loopback, worker killed | In-flight Deep answer fell back to the local model; pool re-split across the two remaining laptops (0–24 / 25–47) and Deep was back in 39 s, app not restarted |
| Qwen3-30B-A3B across Laptop 1 + Laptop 2 (the real MacBooks) over Wi-Fi | not yet measured |

The 30B is faster than Qwen3 8B (64–69 vs 42–45 tok/s) because it's a mixture of experts: only about 3B of its parameters are active per token.

## Decisions

Choices made while building, where the project guide left room:

- **QVAC's own RPC instead of building llama.cpp.** QVAC Fabric is QVAC's llama.cpp fork, uses the same GGUF model format, and ships prebuilt for macOS and Windows (including CUDA and CPU backends), so there's no CMake build. `@qvac/sdk` exposes `startRpcServer`, `discoverRpcServers` and `loadModel` with RPC servers and a layer split. That means the guide's `build_llamacpp.sh`, `llama-server` and `rpc-server` binaries are not used.
- **The coordinator is a separate process.** A native abort in the RPC client (for example a worker vanishing mid-token) kills its QVAC worker process. Keeping the coordinator separate means that never takes down the app's Quick answers. The supervisor restarts it; before exiting it SIGKILLs its own orphaned QVAC child, which could otherwise keep holding the worker's single RPC connection.
- **Workers expose exactly one device** (`MTL0`, `CUDA0` or `CPU`). By default the RPC server also offers a CPU "BLAS" device, and layers placed there abort the worker (`unsupported op RMS_NORM`).
- **Liveness via a heartbeat on RPC port + 1**, checked every 2 s; a worker is lost after 3 misses in a row. The RPC port serves one client at a time, so probing it while connected looks like a dead worker. Workers also exit if their own QVAC process dies, so a crashed RPC server never looks healthy.
- **Auto split by default**: weights from each laptop's usable memory (macOS GPU budget, CUDA VRAM, or RAM minus ~4 GB on CPU), reported by each worker's heartbeat. It works for Macs with different RAM, for any mix of Macs and PCs, and for laptops that join later, without editing the config. A fixed array is still accepted.
- **Join by restarting, not by hot-patching.** A newcomer triggers the same restart as a lost worker, after the request queue drains, so there is one load path to get right.
- **Layer map from the engine log**, not from our own arithmetic, whenever the log lines are there.
- **Hugging Face URLs for the 30B and 14B**, because the QVAC registry doesn't have them. QVAC downloads and caches the GGUF from the URL. The local model and the smaller pool models come from the QVAC registry.
- **One `POOL_SECRET`** gives the API bearer token, the private Hyperswarm topic and the tunnel keys.
- **Timeouts:** 15 s to first token, 150 s total, then a 30 s cooldown on the local model. Prompt processing across laptops on hotspot Wi-Fi needs more margin than the guide's 10 s / 60 s. The coordinator also restarts itself if a generation stalls for 30 s.
- **Answer caps:** 450 tokens local, 700 on the pool, so one question can't hold the shared pool for minutes. Pool prompts over 24,000 characters or malformed messages get HTTP 400 without restarting anything.
- **Cross-platform supervisor in Node** ([scripts/supervise.js](scripts/supervise.js)) instead of bash `while true` loops, so `npm run pool` / `npm run worker` work on any OS. It restarts on exit code 75 (coordinator) or 70 (worker).
- **Binding:** the app listens on 127.0.0.1 and rejects cross-origin POSTs and non-localhost `Host` headers (CSRF / DNS rebinding). The coordinator listens on 0.0.0.0:8080 so Laptop 2's app can reach it, behind the bearer token; `POOL_BIND=127.0.0.1` restricts it.
- **The Offline badge is a real check:** a bare TCP connect to 1.1.1.1:443 every 10 s, no data sent. No AI request leaves the laptops.

## Honest limitations

- **Splitting fits a bigger model; it doesn't make one answer faster.** Layers run one after another, every token crosses the network, and the slower laptop sets the pace.
- **If Laptop 2 leaves, there is no pool** until it's back: with one worker and `minWorkers` 1, the coordinator waits for it. Meanwhile every app keeps working through the local fallback. Every reload has Laptop 1 re-send the worker's slice over the network (several GB for the 30B), which takes minutes on hotspot Wi-Fi.
- **The split engine is QVAC Fabric's llama.cpp RPC backend.** QVAC didn't ship "swarm inference" as a product feature; PoolMind composes QVAC's RPC primitives into one.
- **`rpc-server` is unauthenticated** on the LAN path, so keep LAN mode on your own hotspot. The hypertele tunnel fixes this: RPC on loopback, access gated by `POOL_SECRET`.
- **Hyperswarm topic discovery is untested between real laptops.** QVAC refuses to announce a loopback address, so it couldn't be tested on one machine. The static `POOL_SERVERS` and tunnel paths were.
- **Laptop 1 and Laptop 2 have not run the pool together over Wi-Fi yet.** The auto split on real hardware, the 3-laptop split and the join have only run on one machine over loopback.
- **The "can't run it alone" claim assumes default settings** and depends on Laptop 2's RAM (unknown at the time of writing): with 32 GB or more it could hold the 30B itself, so the claim is only about Laptop 1; with 8 GB the pair is too tight for the 30B and the demo uses the 14B, which one laptop can hold. With `iogpu.wired_limit_mb` raised, a 24 GB Mac could just about hold the 30B on its own with little left for macOS.
- **Tunnel restart quirk:** when a tunnelled host dies, the worker-side tunnel can keep the RPC server's single client slot, so the next load hangs. Restart that worker *and* its tunnel.
- **Tunnel seeds are visible in `ps`** to other users on the same laptop (hypertele takes them on the command line).
- **One Deep generation at a time**; concurrent Deep questions queue.
- **Joining costs a full reload.** A new laptop is added by restarting the coordinator and loading the model again, so Deep is unavailable (answered locally) for the length of a load. Tested on loopback only; joining in discovery mode (Hyperswarm) is untested.
- **Stopping the coordinator with Ctrl+C while a model is loaded can leave a worker's RPC server wedged** (seen once). If the next load hangs, restart the worker.

## Checks before the demo

- [ ] Both laptops on the team hotspot.
- [ ] Same `POOL_SECRET` on both, and `POOL_URL=http://<laptop1-ip>:8080` on Laptop 2 (no "pool rejected our token").
- [ ] Laptop 1: the 30B (and the 14B backup) are cached (`npm run setup -- --pool`) before going offline.
- [ ] Laptop 2: RAM checked (Apple menu  → About This Mac); its "usable memory" on the dashboard matches about 2/3 of it, and the demo claim matches [the table](#models).
- [ ] From Laptop 1, `curl http://<laptop2-ip>:50053/health` answers (worker running, firewall allows `node`).
- [ ] The pool loads, and the layer map shows two slices with "Layer ranges from the engine's load log."
- [ ] Deep answers stream from the pool.
- [ ] With no internet: Quick works on both laptops, and the badge says "Offline · no internet".
- [ ] The demo question, 3× each on the real pool: Quick wrong, Deep right.
- [ ] Ctrl+C Laptop 2's worker: its card shows Offline and Deep falls back to "Pool unavailable — answered locally" within 15 s.
- [ ] Restart the worker: Deep comes back from the pool without restarting the app. Time it, and decide whether to show it on stage.
- [ ] Activity Monitor: no swap on either laptop (close other apps).
- [ ] tok/s and first-token times are measured and shown, not invented.
- [ ] Browser network tab: only `localhost:3000` requests.

## Optional: adding a Windows laptop

Not used at the demo; the pool works the same way with a Windows worker as a third laptop (or instead of Laptop 2). **Nothing has run on a Windows machine yet:** the `.ps1` scripts are unverified, and the CUDA path is based on inspecting the QVAC Windows binaries (`qvac-ggml-cuda.dll` imports `cublas64_13.dll`), not on a run.

**Setup.** Node.js ≥ 22.9, the repo, and a `.env` with the same `POOL_SECRET` and `POOL_URL=http://<laptop1-ip>:8080`. In PowerShell in the repo folder, allow local scripts once (`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, or run each script as `powershell -ExecutionPolicy Bypass -File scripts\<name>.ps1 ...`), then:

```powershell
npm install
.\scripts\setup_models.ps1                      # local model only; the worker gets its layers from Laptop 1
.\scripts\start_worker.ps1 --name "Windows"     # terminal 1: the pool worker
npm start                                       # terminal 2: the app, http://localhost:3000
```

On Laptop 1, list both workers: `POOL_SERVERS=<laptop2-ip>:50052,<win-ip>:50052 npm run pool`.

**Device (CUDA or CPU, never Vulkan).** The worker uses `CUDA0` if `nvidia-smi` works and CUDA 13 is installed: an NVIDIA driver R580 or newer, plus the CUDA Toolkit 13.x, which provides `cublas64_13.dll` in `%CUDA_PATH%\bin\x64` (open a new terminal after installing). Otherwise it uses `CPU`. It never picks Vulkan, which would land on an Intel iGPU such as the Iris Xe. Force a device with `--device CPU` / `--device CUDA0` or `WORKER_DEVICE`; if an auto-picked `CUDA0` fails to start, the worker falls back to CPU. The local Quick model follows the same rule. Check what it will pick:

```powershell
node scripts/detect_device.js
# e.g. "CUDA0 — NVIDIA GeForce RTX … (CUDA)" or "CPU — no NVIDIA GPU (nvidia-smi not found or failed)"
```

**Memory.** With `CUDA0`, the auto split sizes the Windows share by the GPU's **VRAM**; on CPU, by RAM minus ~4 GB (~12 GB on a 16 GB laptop). With a fixed array split, make sure the Windows share fits; if not, use `--device CPU` or shift the weights towards Laptop 1 and Laptop 2. Example (computed, not measured): Laptop 1 (budget 16 GB) + Laptop 2 with 16 GB (10.7 GB) + Windows on CPU (~12 GB) gives weights 16 : 10.7 : 12, i.e. roughly 41 % / 28 % / 31 % of the layers (the order of the two workers follows their addresses).

**Firewall (LAN mode only).**

1. Set the hotspot network to **Private**: Settings → Network & internet → Wi-Fi → (the hotspot) → Network profile type → Private.
2. Once, in an admin PowerShell: `New-NetFirewallRule -DisplayName "PoolMind worker" -Direction Inbound -Protocol TCP -LocalPort 50052,50053 -Profile Private -Action Allow`. `start_worker.ps1` checks for this rule and prints the command if it's missing; it adds the rule itself when run elevated.
3. If Windows asks whether to allow Node.js or `bare.exe`, allow it on **Private** networks. Clicking Cancel creates a Block rule, which overrides the Allow rule; the script warns about it.
4. If the worker binds the wrong adapter (VPN, Hyper-V, WSL), pass the hotspot address: `--host <hotspot IPv4>`.

**Tunnel mode.** On Windows: `.\scripts\start_worker.ps1 --host 127.0.0.1 --no-announce --name windows`, then `.\scripts\tunnel.ps1 worker windows`. On Laptop 1, open both tunnels at once with `npm run tunnel -- host laptop2 windows`, which prints a `POOL_SERVERS` list with both (`127.0.0.1:51000,127.0.0.1:51010`).

## Repository layout

```text
server/   index.js        app: Express API + static UI, Offline check
          router.js       Quick / Deep routing with local fallback
          pool.js         coordinator client: status polling, streaming, timeouts
          qvac.js         QVAC local model (Llama 3.2 1B)
          coordinator.js  pool host: discovery, heartbeat, split load, layer map, OpenAI endpoint
          models.js       every model PoolMind uses, POOL_MODEL choices
          poolConfig.js   config/pool.json + env, topic and token derivation
          devices.js      default device per machine (MTL0 / CUDA0 / CPU), usable memory
web/      index.html · app.js · style.css      chat + pool dashboard
config/   pool.example.json
scripts/  supervise.js                         restart loop (npm run pool / worker)
          start_worker.{js,ps1,sh}             pool worker
          start_pool.{ps1,sh}                  coordinator wrappers
          tunnel.{js,ps1,sh}                   hypertele tunnel
          setup_models.{js,ps1,sh}             model download
          smoke_local.js                       local QVAC smoke test (npm run smoke)
          detect_device.js                     which device the worker will use (Windows: CUDA or CPU)
qvac/     worker.entry.mjs                     QVAC worker entry generated by the SDK bundler (LLM plugin + RPC server provider)
```

## Team

| Owner | Area |
|---|---|
| A | llama.cpp / QVAC RPC pool across laptops, hypertele tunnel |
| B | Coordinator, layer map, QVAC local fallback |
| C | UI, demo script, Devpost |
