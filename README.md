# PoolMind

**A capable LLM needs more memory than any one student laptop has. PoolMind splits one large model layer by layer across several laptops, so together they run a model none of them can run alone, privately, with no cloud and no server. QVAC runs on every laptop as the local fallback, so if the pool breaks, each laptop keeps working on its own.**

Built at GreatUniHack 2026 for the Tether track, "Be your own datacenter". Our setup: three laptops on our own phone hotspot.

| Laptop | Role | Hardware | Pool device |
|---|---|---|---|
| MacBook (MacBook Pro M5) | Pool host + coordinator (holds the first slice) | 24 GB unified memory | Metal (`MTL0`) |
| MacBook 2 | Worker | RAM unknown: **check it** (Apple menu → About This Mac) | Metal (`MTL0`) |
| Windows | Worker | i7-12700H, 16 GB | CUDA (`CUDA0`) if NVIDIA + CUDA 13, else CPU |

The UI has two parts:

- **Chat.** *Quick* answers come from this laptop's QVAC model (Llama 3.2 1B). *Deep* answers come from the pool (Qwen3-30B-A3B split across all three laptops). If the pool is down, Deep is answered locally and says so.
- **Pool dashboard.** A layer map coloured per laptop; one card per laptop (online/offline, backend Metal/CUDA/CPU, layers held, measured slice memory, usable memory); "Does it fit?" bars comparing the model size with each laptop's usable memory; the last Deep answer's tok/s and time to first token; and an Offline badge.

## Tether track criteria

| Criterion | What PoolMind does |
|---|---|
| **Problem & impact** | Good models need about 16–20 GB just for their weights, and most student laptops have 8–16 GB. Cloud AI isn't an option for private notes, unpublished work or exam prep under data rules. PoolMind lets a group pool the laptops they already own and run a model none of them can run alone, with nothing leaving the room. |
| **QVAC implementation** | The QVAC SDK (`@qvac/sdk`) runs the local model on every laptop **and the pool itself**. Workers run QVAC's in-process GGML RPC server (`startRpcServer`). The coordinator finds them with `discoverRpcServers` on a Hyperswarm topic, then calls `loadModel` with `rpc-servers`, `devices`, `split-mode: layer` and `tensor-split` to place the model's layers across the laptops. The local Llama 3.2 1B is downloaded peer to peer from the QVAC model registry. |
| **Pears stack** | Workers announce themselves on a Hyperswarm topic derived from the team secret. The optional transport is a hypertele tunnel over Hyperswarm (end-to-end encrypted and authenticated), with keys derived from `POOL_SECRET` and the worker name, so nobody types IP addresses or public keys. |
| **Technical architecture** | Mixed hardware: Apple Metal on two Macs plus CUDA or CPU on Windows, in one model. The split is automatic: each laptop gets layers in proportion to the memory it can give. A laptop that comes online later joins the running pool and the model is re-split. A separate, supervised coordinator process means a native crash in the split engine never takes down the app. The local fallback has hard timeouts. The layer map is read from the engine's own load log. |
| **Creativity** | Use QVAC's RPC primitives to turn a few ordinary laptops into one "datacenter" for a single model, instead of each laptop running its own small model. |
| **Design** | Chat plus a live dashboard that shows *why* the pool exists (fit bars), *where* each layer lives (layer map) and *what it costs* (real tok/s and first-token time). Every answer is labelled with where it ran. |
| **Presentation** | A 3-minute demo (below): offline proof, "no laptop can run it alone", the pool answering across three laptops, pull one out, the pool carries on (or falls back), put it back and watch it join. |

## How it works

```text
  MacBook Pro M5 (24 GB) — pool host
  ──────────────────────────────────────────────────────────────────────────────────────
  browser ─► app (npm start, 127.0.0.1:3000) ── Quick / fallback ──► QVAC Llama 3.2 1B (Metal)
               │ Deep
               ▼
  coordinator (npm run pool, :8080)  ◄── HTTP + bearer token ──  apps on MacBook 2 and Windows
    QVAC loadModel, split-mode layer,                             (POOL_URL=http://<mac-ip>:8080;
    tensor-split auto (by usable memory)                           Quick / fallback on their own 1B)
    │
    ├─ MTL0 (Metal) ─ slice 1: first layers
    │
    ├─ RPC0 ── LAN TCP or hypertele tunnel ──►  MacBook 2 — worker (npm run worker)
    │                                           QVAC GGML RPC server :50052 · MTL0 · heartbeat :50053
    │                                           slice 2: middle layers
    │
    └─ RPC1 ── LAN TCP or hypertele tunnel ──►  Windows (i7-12700H, 16 GB) — worker (start_worker.ps1)
                                                QVAC GGML RPC server :50052 · CUDA0 or CPU · heartbeat :50053
                                                slice 3: last layers + output

  per token: slice 1 on the MacBook → hidden state to slice 2 → slice 3 → result back to the MacBook
  (workers are ordered by address, so which one holds the middle slice depends on the IPs)
```

- **The model is split, not copied.** Each laptop holds a contiguous slice of the layers. For every token, the MacBook (host) runs its layers and passes the hidden state (activations, a few KB) on to the next laptop's slice, and so on to the last one, whose result comes back to the MacBook.
- **The split is automatic** (`"split": "auto"`, the default in [config/pool.example.json](config/pool.example.json)). Each laptop gets layers in proportion to the memory it can give ([server/devices.js](server/devices.js), `usableMemory`): on a Mac, the macOS default GPU budget (about 2/3 of RAM up to 32 GB, about 3/4 above; raise it with `sudo sysctl iogpu.wired_limit_mb=<MB>`); with CUDA, the GPU's VRAM from `nvidia-smi`; on CPU, RAM minus about 4 GB for the OS and the app. Workers report this figure in their heartbeat. An array such as `[2, 1, 1]` still gives fixed weights in device order: host first, then the workers by address.
- **The coordinator** ([server/coordinator.js](server/coordinator.js)) runs on the MacBook (host). It finds workers (Hyperswarm topic, or a static/tunnelled `POOL_SERVERS` list), checks each one's heartbeat, loads the model across its own GPU plus the workers' devices, and serves an OpenAI-compatible endpoint. One generation at a time.
- **Workers** ([scripts/start_worker.js](scripts/start_worker.js)) run QVAC's RPC server exposing exactly one device (Metal, CUDA or CPU), plus a heartbeat on RPC port + 1. They download nothing: the coordinator sends each worker its slice of the weights over the network when it loads the model.
- **Fallback.** The app ([server/router.js](server/router.js), [server/pool.js](server/pool.js)) polls the pool every 2 s. If the pool is down, gives no first token in 15 s, takes over 150 s or errors, the question is answered by the local QVAC model with a "Pool unavailable — answered locally" banner. After a failure the app stays local for 30 s before trying the pool again.
- **When a laptop drops out**, the coordinator notices (3 missed heartbeats, or a stalled or failed generation), exits, and is restarted by [scripts/supervise.js](scripts/supervise.js). It then rediscovers whoever is online and loads the model again across them (with `minWorkers` 1, the two Macs carry on if Windows leaves, provided the model still fits them).
- **Joining the pool.** While the pool is ready, the coordinator looks for new workers every 10 s (`POOL_JOIN_CHECK_MS`): in static mode, `POOL_SERVERS` entries that aren't loaded yet; in discovery mode, workers announced on the topic. A newcomer must answer two checks in a row, so it is noticed within about 20 s. The coordinator then finishes the running and queued answers (new requests meanwhile get HTTP 503, so the apps answer them locally), shows "*Windows* joined — re-splitting the model across *3* laptops", and restarts to load the model across everyone. Tested on loopback with the 1B model: re-split within about 13–20 s. Joining in discovery mode is untested.
- **The layer map is read from the engine, not invented.** During the load, the coordinator subscribes to QVAC's server log and collects the per-device buffer lines (`MTL0_Mapped model buffer size`, `RPC0[…] KV buffer size`, `compute buffer size`). The KV cache is allocated per layer, so each device's share of it gives its layer count, and the buffer sizes give the memory each slice actually uses ("measured" on the card). If those lines are missing, the dashboard falls back to ranges computed from the split and says so ("Layer ranges from the configured split").

## Models

| Role | Model | Size (Q4_K_M) | Source | Notes |
|---|---|---|---|---|
| **Pool, default** (`qwen3-30b-a3b`) | Qwen3-30B-A3B-Instruct-2507 | 18.6 GB | Hugging Face (unsloth GGUF) | Mixture of experts, about 3B parameters active per token, so it's fast for its size. 48 layers. |
| Pool, backup (`qwen2.5-14b`) | Qwen2.5-14B-Instruct | 9.0 GB | Hugging Face (bartowski GGUF) | Fits on one laptop, so **drop the "no laptop could run it alone" claim** if you use it. |
| Pool (`qwen3-8b`) | Qwen3 8B | 5.0 GB | QVAC registry | What most of the measured numbers below use. |
| Pool (`qwen3-4b`) | Qwen3 4B | 2.5 GB | QVAC registry | |
| Pool, test (`llama-1b`) | Llama 3.2 1B | 0.8 GB | QVAC registry | Gets the RPC link working before the big model has downloaded. |
| **Local** (Quick + fallback) | Llama 3.2 1B Instruct Q4_0 | 0.8 GB | QVAC registry (P2P) | Runs on every laptop. |

**Why the 30B needs the pool.** 18.6 GB of weights don't fit the M5's default GPU budget (about 16 GB, i.e. 2/3 of 24 GB), nor the Windows laptop (about 12 GB usable on CPU: 16 GB minus ~4 GB for the OS; with CUDA, its VRAM), nor MacBook 2 unless its budget is above 18.6 GB (check its RAM: with 32 GB or more its budget is about 21 GB or more, and the "no laptop can run it alone" claim no longer holds for it).

**How the layers are placed.** llama.cpp places the 48 layers plus the output layer ($n+1 = 49$ slots) by cumulative split fraction: with weights $w_1, \dots, w_k$ (host first), slot $i$ goes to the first laptop $d$ with $i/49 < \sum_{j \le d} w_j / \sum_j w_j$. With `"split": "auto"`, $w_j$ is laptop $j$'s usable memory in GB, so a laptop with twice the memory gets about twice the layers. For example, if MacBook 2 has 16 GB (budget ~10.7 GB) and Windows runs on CPU (~12 GB), the weights are about 16 : 10.7 : 12, i.e. roughly 41 % / 28 % / 31 % of the layers (computed, not measured; the order of the two workers follows their addresses).

Measured 2-laptop example (one M3 Max, worker as a separate local process over loopback, fixed split `[2, 1]`): slot $i$ goes to the host if $i/49 < 2/3$, i.e. $i \le 32$, and the engine's load log agrees:

| Laptop | Layers (from the engine log) | Slice memory, measured |
|---|---|---|
| Host (Metal) | 0–32 (33 layers) | 12.06 GB |
| Worker | 33–47 + output (15 layers + output) | 5.97 GB |

On the real laptops, the dashboard shows the ranges and slice sizes read from each load's log. The 3-way split of the 30B hasn't been measured yet (see [Measured numbers](#measured-numbers)).

**Choosing a model:** set `POOL_MODEL` on the MacBook (host), both for the download and for the coordinator:

```bash
POOL_MODEL=qwen2.5-14b npm run setup -- --pool    # download the backup
POOL_MODEL=qwen2.5-14b npm run pool               # run it
```

The macOS GPU budget can be raised (until reboot) with `sudo sysctl iogpu.wired_limit_mb=<MB>`. The dashboard's "usable memory" for a Mac, and so its share under the auto split, assumes the default budget.

## Setup

All three laptops: Node.js ≥ 22.9 (for `--env-file-if-exists`), the repo, and `npm install`. Models come prebuilt with QVAC, so nothing is compiled.

Every laptop needs a `.env` with **the same** `POOL_SECRET`. Generate it once and copy it to the other two laptops:

```bash
openssl rand -hex 24          # → put it in .env as POOL_SECRET=<that value>
```

The secret gives the coordinator's API token (`sha256("api:" + secret)`), the private Hyperswarm topic and the tunnel keys. Without it, workers refuse to announce and the coordinator refuses to discover. The tunnel needs at least 32 characters.

### MacBook (pool host + coordinator)

```bash
npm install
# .env: POOL_SECRET=<shared secret>
npm run setup                 # local model (Llama 3.2 1B) from the QVAC registry
npm run setup -- --pool       # also the pool model into QVAC's cache (18.6 GB for the default; do this on good Wi-Fi)
cp config/pool.example.json config/pool.json   # optional: edit hostName, split, minWorkers
```


`config/pool.json` (or the example, if you don't copy it) sets `hostName` ("MacBook"), `hostDevice` (`MTL0`), `split` (`"auto"`: weights from each laptop's usable memory; or an array such as `[2, 1, 1]`, one weight per device, host first, then workers by address; an array of the wrong length, or `"auto"` when a laptop reports no usable memory, falls back to an equal split), `minWorkers` (1), `ctxSize` (4096), `workerNames` (RPC URL → display name) and `servers` (a static worker list). While `topic` still contains `change-me`, the real topic is derived from `POOL_SECRET`.

### MacBook 2 (worker + app)

```bash
npm install
# .env: POOL_SECRET=<same secret as the MacBook>
#       POOL_URL=http://<MacBook-ip>:8080
npm run setup                               # local model only; the worker gets its layers from the MacBook
npm run worker -- --name "MacBook 2"        # terminal 1: the pool worker (Metal, MTL0)
npm start                                   # terminal 2: the app, http://localhost:3000
```

Check how much RAM it has (Apple menu → About This Mac): its usable memory, and so its share of the layers, is about 2/3 of that. If macOS asks whether to allow incoming network connections for `node`, allow them.

### Windows laptop (worker + app)

Use PowerShell in the repo folder. Allow local scripts once:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
# or run each script as: powershell -ExecutionPolicy Bypass -File scripts\<name>.ps1 ...
```

```powershell
npm install
# .env: POOL_SECRET=<same secret as the MacBook>
#       POOL_URL=http://<MacBook-ip>:8080
.\scripts\setup_models.ps1                      # local model only; the worker gets its layers from the MacBook
.\scripts\start_worker.ps1 --name "Windows"     # terminal 1: the pool worker
npm start                                       # terminal 2: the app, http://localhost:3000
```

**Device (CUDA or CPU, never Vulkan).** The worker uses `CUDA0` if `nvidia-smi` works and CUDA 13 is installed: an NVIDIA driver R580 or newer, plus the CUDA Toolkit 13.x, which provides `cublas64_13.dll` in `%CUDA_PATH%\bin\x64`. Open a new terminal after installing. Otherwise it uses `CPU`. It never picks Vulkan, which would land on the Intel Iris Xe. Force a device with `--device CPU` / `--device CUDA0` or `WORKER_DEVICE`. If an auto-picked `CUDA0` fails to start, the worker falls back to CPU. Check what it will pick:

```powershell
node scripts/detect_device.js
# e.g. "CUDA0 — NVIDIA GeForce RTX … (CUDA)" or "CPU — no NVIDIA GPU (nvidia-smi not found or failed)"
```

The local Quick model on Windows follows the same rule (CUDA if available, else CPU).

With `CUDA0`, the Windows slice (plus its share of the KV cache) must fit the GPU's **VRAM**, not system RAM. The auto split sizes the Windows share by VRAM, so a small GPU gets fewer layers; on CPU it is sized by RAM minus ~4 GB (~12 GB), which can mean more layers than a small GPU would take. With a fixed array split, make sure the Windows share fits; if not, use `--device CPU` or shift the weights towards the Macs.

**Firewall (LAN mode only).**

1. Set the hotspot network to **Private**: Settings → Network & internet → Wi-Fi → (the hotspot) → Network profile type → Private.
2. Once, in an admin PowerShell:
   ```powershell
   New-NetFirewallRule -DisplayName "PoolMind worker" -Direction Inbound -Protocol TCP -LocalPort 50052,50053 -Profile Private -Action Allow
   ```
   `start_worker.ps1` checks for this rule and prints the command if it's missing. It adds the rule itself when run elevated.
3. If Windows asks whether to allow Node.js or `bare.exe`, allow it on **Private** networks. Clicking Cancel creates a Block rule, which overrides the Allow rule; the script warns about it.
4. If the worker binds the wrong adapter (VPN, Hyper-V, WSL), pass the hotspot address: `--host <hotspot IPv4>`.

## Running

### LAN mode (team hotspot, workers found over Hyperswarm)

`rpc-server` has no authentication, so use LAN mode only on your own hotspot, never on venue Wi-Fi. The coordinator ignores announced workers on non-private addresses.

| Where | Command |
|---|---|
| MacBook 2, terminal 1 | `npm run worker -- --name "MacBook 2"` (binds the hotspot IP, port 50052, announces on the topic) |
| MacBook 2, terminal 2 | `npm start` (with `POOL_URL=http://<MacBook-ip>:8080` in `.env`) |
| Windows, terminal 1 | `.\scripts\start_worker.ps1 --name "Windows"` (same, on Windows) |
| Windows, terminal 2 | `npm start` (with `POOL_URL=http://<MacBook-ip>:8080` in `.env`) |
| MacBook, terminal 1 | `npm run pool` (coordinator under the supervisor; waits for `minWorkers`, then loads) |
| MacBook, terminal 2 | `npm start` → http://localhost:3000 |

If Hyperswarm discovery doesn't find the workers, skip it: start both workers with `--no-announce`, and on the MacBook run `POOL_SERVERS=<mac2-ip>:50052,<win-ip>:50052 npm run pool`.

**Join the pool live.** Start the pool with the two Macs only (MacBook 2's worker running, Windows' not), and ask a Deep question. Then start the Windows worker. Within about 20 s the coordinator notices it, finishes any answer in progress, shows "Windows joined — re-splitting the model across 3 laptops" and reloads across all three. With `POOL_SERVERS`, list both workers from the start (`POOL_SERVERS=<mac2-ip>:50052,<win-ip>:50052`): with `minWorkers` 1 the pool loads with whichever are online, and the missing one joins when it appears. Tested on loopback with the 1B model (re-split within about 13–20 s); on the hotspot with the 30B the reload itself takes minutes, because the MacBook re-sends each worker its slice.

### Tunnel mode (hypertele over Hyperswarm: encrypted, nothing exposed on the LAN)

```powershell
# Windows: RPC server on loopback only, then tunnel it
.\scripts\start_worker.ps1 --host 127.0.0.1 --no-announce --name windows
.\scripts\tunnel.ps1 worker windows
```

```bash
# MacBook: open the tunnel; it prints the start command
npm run tunnel -- host windows
# → POOL_TRANSPORT='Hyperswarm tunnel (encrypted)' POOL_SERVERS=127.0.0.1:51000 npm run pool
```

The worker name (`windows`) must match on both sides, because the keys are derived from `POOL_SECRET` plus the name. MacBook 2 works the same way with its own name: on MacBook 2, `npm run worker -- --host 127.0.0.1 --no-announce --name mac2` and `npm run tunnel -- worker mac2`; on the MacBook, open both tunnels at once with `npm run tunnel -- host mac2 windows`, which prints a `POOL_SERVERS` list with both (`127.0.0.1:51000,127.0.0.1:51010`).

### Single-machine rehearsal (loopback, nothing exposed)

```bash
npm run worker -- --host 127.0.0.1 --port 50052 --no-announce --name "MacBook 2"
npm run worker -- --host 127.0.0.1 --port 50062 --no-announce --name Windows
POOL_SERVERS=127.0.0.1:50052,127.0.0.1:50062 POOL_BIND=127.0.0.1 npm run pool
npm start
```

Add `POOL_MODEL=qwen3-8b` (or `llama-1b`) to rehearse with a model that fits one machine. Start the second worker after the pool is ready to rehearse a live join. On one machine every worker reports the same usable memory, so the auto split comes out equal; set `"split": [2, 1, 1]` in `config/pool.json` to rehearse an uneven one.

### Environment variables

All npm scripts and the `.ps1`/`.sh` wrappers load `.env` themselves; values set on the command line win.

| Variable | Used by | Default | Meaning |
|---|---|---|---|
| `POOL_SECRET` | all | — | Shared team secret: API token, private topic, tunnel keys. Required in practice. |
| `POOL_URL` | app | `poolUrl` in config (`http://127.0.0.1:8080`) | Where the app finds the coordinator. Set it on MacBook 2 and Windows. |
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
| Coordinator (MacBook) | `GET /pool/status` | Raw pool status |
| Coordinator | `GET /v1/models`, `POST /v1/chat/completions` | OpenAI-compatible (streaming supported); the final chunk carries a `poolmind` object with tok/s, first-token time and laptop names |

Every coordinator request needs `Authorization: Bearer <sha256("api:" + POOL_SECRET)>`; a wrong token gets HTTP 401, and the app shows "pool rejected our token".

## Demo script (3 min)

1. **Problem (20 s).** "A capable model needs more memory than any one student laptop has, and our notes and exam prep shouldn't go to a cloud AI."
2. **Offline proof (10 s).** Phone hotspot has no internet / Wi-Fi off: the badge reads "Offline · no internet".
3. **No laptop can alone (30 s).** Dashboard, "Does it fit?": Qwen3-30B is 18.6 GB; MacBook usable ~16 GB (default macOS GPU budget), MacBook 2 its own budget (about 2/3 of its RAM), Windows ~12 GB on CPU (RAM minus ~4 GB; its VRAM with CUDA). No bar reaches the line. The bars show what each worker reports in its heartbeat. Check them before presenting; if MacBook 2 has 32 GB or more, its bar passes the line, so drop the claim for it.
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
   Press **Quick** first: the 1B answers fast and gets it wrong. Press **Deep**: the button names "Pool · MacBook + MacBook 2 + Windows · Qwen3 30B" (workers in address order), the answer streams and is right. Point at the layer map (three coloured slices, one per laptop, read from the engine log) and the real tok/s and first-token time.
5. **Resilience (30 s).** Ctrl+C the Windows worker. Within seconds the Windows card says Offline and the pool restarts with whoever is left. If the 30B still fits the two Macs (MacBook ~16 GB + MacBook 2's budget, with room for the KV cache), it reloads across them and Deep comes back on its own, without restarting the app; questions asked meanwhile are answered locally with "Pool unavailable — answered locally". If it doesn't fit, the load fails and Deep stays on the local fallback until Windows is back. Check which happens before the pitch. A reload re-sends MacBook 2's slice over Wi-Fi and takes minutes, so don't wait for it on stage. (On loopback this took 39 s; on the hotspot it re-sends the weights, so expect minutes; check it in rehearsal.)
6. **Join (20 s).** Start the Windows worker again. Within about 20 s the dashboard shows "Windows joined — re-splitting the model across 3 laptops"; any answer in progress finishes first. Show the message and the new card; the reload itself takes minutes on the hotspot.
7. **Close (10 s).** "QVAC puts AI on your laptop. PoolMind lets a few laptops run a model none of them could run alone, with no cloud and no server, and each one still works on its own."

## Measured numbers

All measured on **one MacBook Pro (M3 Max, 36 GB)**, with the "worker laptops" as separate local processes on the same machine over loopback TCP. They show the pipeline works; they do **not** predict three laptops over hotspot Wi-Fi. In particular, the MacBook sends each worker its slice over the network on every load (≈6 GB for a Windows share of the 30B), so the first load and every re-split on the real hotspot take minutes, not 21 s.

| What | Result |
|---|---|
| Local Llama 3.2 1B (Quick) | 95–240 tok/s, first token ~0.1 s |
| Qwen3 8B, 2:1 split, host + 1 worker, direct TCP | 42–45 tok/s, first token 0.3–0.8 s, load 7 s (cached) |
| Qwen3 8B, 3-way split, direct TCP | 34–44 tok/s |
| Qwen3 8B, 3-way split, hypertele tunnel | 22–30 tok/s, load 47 s |
| CPU-device worker, Llama 3.2 1B | ~131 tok/s for a 78-word answer |
| Worker killed → detected | ~5 s (a frozen laptop: ~12–13 s) |
| Worker back → Deep from the pool again | ~8–15 s, app not restarted |
| Worker joins a ready pool → re-split, Llama 3.2 1B | within ~13–20 s, app not restarted |
| **Qwen3-30B-A3B, split 2:1, host + 1 worker, direct TCP** | **64–69 tok/s, first token 0.19–0.21 s, load 21 s (from cache)** |
| Qwen3-30B-A3B layer map (engine log) | host 0–32, worker 33–47 + output; measured slices 12.06 GB and 5.97 GB |
| Qwen3-30B-A3B, demo question | Quick wrong 3/3, Deep right 3/3 |
| Qwen3-30B-A3B, 3-way split (auto, equal here) | Joining laptop detected + confirmed in ~20 s, reload 39 s (join → ready 60 s); engine-log layer map 0–16 / 17–32 / 33–47 + out; measured slices 6.46 / 5.70 / 5.97 GB; 62 tok/s, first token 0.64 s |
| Qwen3-30B-A3B, worker killed in a 3-way pool | In-flight Deep answer fell back to the local model; pool re-split across the two remaining laptops (0–24 / 25–47) and Deep was back in 39 s, app not restarted |
| Qwen3-30B-A3B across the real MacBooks + Windows over Wi-Fi | not yet measured |

The 30B is faster than Qwen3 8B (64–69 vs 42–45 tok/s) because it's a mixture of experts: only about 3B of its parameters are active per token.

## Decisions

Choices made while building, where the project guide left room:

- **QVAC's own RPC instead of building llama.cpp.** QVAC Fabric is QVAC's llama.cpp fork, uses the same GGUF model format, and ships prebuilt for macOS and Windows (including CUDA and CPU backends), so there's no CMake build. `@qvac/sdk` exposes `startRpcServer`, `discoverRpcServers` and `loadModel` with RPC servers and a layer split. That means the guide's `build_llamacpp.sh`, `llama-server` and `rpc-server` binaries are not used.
- **The coordinator is a separate process.** A native abort in the RPC client (for example a worker vanishing mid-token) kills its QVAC worker process. Keeping the coordinator separate means that never takes down the app's Quick answers. The supervisor restarts it; before exiting it SIGKILLs its own orphaned QVAC child, which could otherwise keep holding the worker's single RPC connection.
- **Workers expose exactly one device** (`MTL0`, `CUDA0` or `CPU`). By default the RPC server also offers a CPU "BLAS" device, and layers placed there abort the worker (`unsupported op RMS_NORM`).
- **Liveness via a heartbeat on RPC port + 1**, checked every 2 s; a worker is lost after 3 misses in a row. The RPC port serves one client at a time, so probing it while connected looks like a dead worker. Workers also exit if their own QVAC process dies, so a crashed RPC server never looks healthy.
- **Auto split by default**: weights from each laptop's usable memory (macOS GPU budget, CUDA VRAM, or RAM minus ~4 GB on CPU), reported by each worker's heartbeat. It works for any mix of Macs and PCs and for laptops that join later, without editing the config. A fixed array is still accepted.
- **Join by restarting, not by hot-patching.** A newcomer triggers the same restart as a lost worker, after the request queue drains, so there is one load path to get right.
- **Layer map from the engine log**, not from our own arithmetic, whenever the log lines are there.
- **Hugging Face URLs for the 30B and 14B**, because the QVAC registry doesn't have them. QVAC downloads and caches the GGUF from the URL. The local model and the smaller pool models come from the QVAC registry.
- **One `POOL_SECRET`** gives the API bearer token, the private Hyperswarm topic and the tunnel keys.
- **Timeouts:** 15 s to first token, 150 s total, then a 30 s cooldown on the local model. Prompt processing across laptops on hotspot Wi-Fi needs more margin than the guide's 10 s / 60 s. The coordinator also restarts itself if a generation stalls for 30 s.
- **Answer caps:** 450 tokens local, 700 on the pool, so one question can't hold the shared pool for minutes. Pool prompts over 24,000 characters or malformed messages get HTTP 400 without restarting anything.
- **Never Vulkan on the Iris Xe.** Windows uses CUDA when an NVIDIA GPU and the CUDA 13 runtime are present, otherwise CPU.
- **Cross-platform supervisor in Node** ([scripts/supervise.js](scripts/supervise.js)) instead of bash `while true` loops, so `npm run pool` / `npm run worker` work on Windows too. It restarts on exit code 75 (coordinator) or 70 (worker).
- **Binding:** the app listens on 127.0.0.1 and rejects cross-origin POSTs and non-localhost `Host` headers (CSRF / DNS rebinding). The coordinator listens on 0.0.0.0:8080 so the other laptops' apps can reach it, behind the bearer token; `POOL_BIND=127.0.0.1` restricts it.
- **The Offline badge is a real check:** a bare TCP connect to 1.1.1.1:443 every 10 s, no data sent. No AI request leaves the laptops.

## Honest limitations

- **Splitting fits a bigger model; it doesn't make one answer faster.** Layers run one after another, every token crosses the network, and the slower laptop sets the pace.
- **If a worker leaves, the pool restarts** with whoever is left (at least `minWorkers`, 1 by default) and reloads. Meanwhile every app keeps working through the local fallback. Every reload, including the one after a laptop leaves or joins, has the MacBook re-send each worker's slice over the network (several GB per worker for the 30B), which takes minutes on hotspot Wi-Fi. If the remaining laptops can't hold the model, the load fails and Deep stays local until enough memory is back.
- **The split engine is QVAC Fabric's llama.cpp RPC backend.** QVAC didn't ship "swarm inference" as a product feature; PoolMind composes QVAC's RPC primitives into one.
- **`rpc-server` is unauthenticated** on the LAN path, so keep LAN mode on your own hotspot. The hypertele tunnel fixes this: RPC on loopback, access gated by `POOL_SECRET`.
- **Nothing has run on a Windows machine yet.** The `.ps1` scripts are unverified, and the CUDA path is based on inspecting the QVAC Windows binaries (`qvac-ggml-cuda.dll` imports `cublas64_13.dll`), not on a run.
- **Hyperswarm topic discovery is untested between real laptops.** QVAC refuses to announce a loopback address, so it couldn't be tested on one machine. The static `POOL_SERVERS` and tunnel paths were.
- **Three laptops have not run together yet.** The 3-way split, the auto split on real hardware and the live join have only run on one machine over loopback.
- **The "no laptop alone" claim assumes default settings** and depends on MacBook 2's RAM (unknown at the time of writing; with 32 GB or more it could hold the 30B itself). With `iogpu.wired_limit_mb` raised, a 24 GB Mac could just about hold the 30B on its own with little left for macOS.
- **Tunnel restart quirk:** when a tunnelled host dies, the worker-side tunnel can keep the RPC server's single client slot, so the next load hangs. Restart that worker *and* its tunnel.
- **Tunnel seeds are visible in `ps`** to other users on the same laptop (hypertele takes them on the command line).
- **One Deep generation at a time**; concurrent Deep questions queue.
- **Joining costs a full reload.** A new laptop is added by restarting the coordinator and loading the model again, so Deep is unavailable (answered locally) for the length of a load. Tested on loopback with the 1B model only; joining in discovery mode (Hyperswarm) is untested.
- **Stopping the coordinator with Ctrl+C while a model is loaded can leave a worker's RPC server wedged** (seen once). If the next load hangs, restart the workers.

## Checks before the demo

- [ ] Same `POOL_SECRET` on all three laptops, and `POOL_URL=http://<MacBook-ip>:8080` on MacBook 2 and Windows (no "pool rejected our token").
- [ ] MacBook: the 30B (and the 14B backup) are cached (`npm run setup -- --pool`) before going offline.
- [ ] MacBook 2: RAM checked; its "usable memory" on the dashboard matches about 2/3 of it.
- [ ] Windows: `node scripts/detect_device.js` shows the expected device; the network is Private; the firewall rule exists.
- [ ] With no internet: Quick works on all three laptops, and the badge says "Offline · no internet".
- [ ] Deep streams from the pool; the layer map shows three slices, with "Layer ranges from the engine's load log."
- [ ] The demo question is tested: Quick wrong, Deep right, several times in a row.
- [ ] Killing the Windows worker: its card shows Offline, and you know whether the pool comes back on the two Macs or stays on the local fallback (and how long the reload takes).
- [ ] Restarting the Windows worker: "Windows joined — re-splitting…" appears within ~20 s and Deep comes back on three laptops without restarting the app (and you know how long it takes).
- [ ] tok/s and first-token times are measured and shown, not invented.
- [ ] Browser network tab: only `localhost:3000` requests.

## Repository layout

```text
server/   index.js        app: Express API + static UI, Offline check
          router.js       Quick / Deep routing with local fallback
          pool.js         coordinator client: status polling, streaming, timeouts
          qvac.js         QVAC local model (Llama 3.2 1B)
          coordinator.js  pool host: discovery, heartbeat, split load, layer map, OpenAI endpoint
          models.js       every model PoolMind uses, POOL_MODEL choices
          poolConfig.js   config/pool.json + env, topic and token derivation
          devices.js      default device per machine (MTL0 / CUDA0 / CPU)
web/      index.html · app.js · style.css      chat + pool dashboard
config/   pool.example.json
scripts/  supervise.js                         restart loop (npm run pool / worker)
          start_worker.{js,ps1,sh}             pool worker
          start_pool.{ps1,sh}                  coordinator wrappers
          tunnel.{js,ps1,sh}                   hypertele tunnel
          setup_models.{js,ps1,sh}             model download
          smoke_local.js                       local QVAC smoke test (npm run smoke)
          detect_device.js                     which device the worker will use
qvac/     worker.entry.mjs                     QVAC worker entry generated by the SDK bundler (LLM plugin + RPC server provider)
```

## Team

| Owner | Area |
|---|---|
| A | llama.cpp / QVAC RPC pool across laptops, hypertele tunnel |
| B | Coordinator, layer map, QVAC local fallback |
| C | UI, demo script, Devpost |
