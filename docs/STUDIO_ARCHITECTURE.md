# Studio architecture and baseline audit

Reviewed 14 December 2026 against main at `787952a`. The capture experiment in PR 383 has its own release process. It is outside this branch.

## Paths on main

```mermaid
flowchart LR
  A["Host and guests · React + Web Audio"] <-->|"ICE, peer media, data channels"| B["Browsers"]
  A <-->|"REST, /ws signaling"| C["Express + ws · server"]
  C --> D[("PostgreSQL when configured")]
  A <-->|"/sfu · optional WebRTC"| E["media-server · werift"]
  A -->|"program over /rtmp"| E
  E --> F["FFmpeg · RTMP destinations, HLS, export"]
  A --> G[("Browser library · IndexedDB, OPFS, chosen folder")]
  E --> H[("Private object storage, when configured")]
  G --> I["Local Whisper worker or explicit server transcription"]
  I --> J["Saved transcript, cuts, clip rendering"]
```

### Verified in the source

* npm workspaces comprise `client`, `shared`, `server` and `media-server`. React 18, Vite, TypeScript, React Router and hooks drive the UI. `main.tsx` loads Home, Studio, Join, Review, Watch and recovery routes. Home uses workspace navigation. Local component state and refs, context, local storage and IndexedDB cover different lifetimes. Inter, global theme variables, Workspace styles, StudioIcon and native dialogs are reusable. There is no need for a new navigation framework.
* `StudioRoom` composes device, screen, room, RTC, program video, broadcast audio, recording and relay hooks. `useWebRTC` sets up peer connections with ICE configuration from the server. Optional SFU membership, authenticated via a short-lived token, can replace mesh streams. Room snapshots and signaling messages are independent of post-production. Hosts or authorized producers manage guests, media, layouts, rundown, overlays and chat.
* The Express app registers origin checks, security headers, payload and IP limits. `/api/auth` supports accounts, sessions and recovery. Passwords use scrypt with salt and session tokens are stored hashed on the server. Studio creation policy, room host tokens, account sessions and paid AI entitlement are distinct. `/api/rooms`, `/api/watch`, `/api/ice-config`, recording catalogs, workspace, team and brand routes coexist with AI transcription, highlights, episode copy and caption translation. WebSocket signaling has its own origin, join, rate and role checks. `/metrics`, health, client error reporting and server error paths are separate. Never log source text, URLs with credentials or raw upstream failures.
* The Postgres services create tables at initialization. These cover accounts, password resets and sessions, room snapshots, recording, brand, workspace-studio, account-workspace and team catalogs. The recording catalog is keyed by room and recording with a room/update index. The room host must authorize access. Catalog metadata is insufficient for audio decoding. Several services have memory-only or unavailable modes without their backing configuration. An account session does not prove ownership of an arbitrary file URL.
* `useRecording`, `useLocalRecording`, program mixing and transport capture program and participant tracks. Native MediaRecorder and opt-in WebCodecs modes, folder writes, OPFS recovery, resumable guest transfers and private backup have independent failure paths. The local library is IndexedDB `livestream-studio-recording-library` v2. Stores are `sessions`, `files` (indexed by session) and `transcript-projects`. Browser storage is device/profile scoped and can be evicted. Downloads, voluntary Drive handoff, media exports, review shares and optional private S3-compatible recovery each have separate authorization and retention.
* The media service terminates relay and SFU sockets, checks destinations, handles held broadcasts, upload, private recovery, review, premiere, presentation and export paths. FFmpeg commands use argument arrays and child processes. RecordingExportJobStore persists media job manifests and tracks pending/running work. This server has live relay duties. It must not load ML models for the new flow. Rate-limit sweeps, snapshot maintenance, cleanup, health, schedulers and reconnect tasks are already present.
* GitHub Actions runs workspace tests, lint, builds and serial browser checks. The longer camera qualification uses workflow dispatch. The deploy workflow gates on live use and tests, publishes the client to the deploy branch for Hostinger and triggers Render hooks for affected services. `render.yaml` separates signaling and media, with database, TURN, host policy, OpenAI and storage settings supplied as environment variables. Docker, Kubernetes and monitoring directories provide other deployment options. Their existence does not identify the running production version.

## Findings and boundaries

| Area | Finding on main | Decision |
| --- | --- | --- |
| Transcription | Browser worker uses Transformers.js with WebGPU/WASM and overlapping 16 kHz windows. Server uses the OpenAI key behind an AI guard. Short cloud requests can include video and filenames. | Reuse the worker. Minimize outbound data, verify eligibility and require a deliberate choice. |
| Saved work | Studio has cut/restore, preview, excerpt, clip captions and edit archives. A saved project needs an explicit save. Home has download and delete but lacks transcription. | Reuse the recording and project stores. Make jobs recoverable and support review and correction from Home. |
| Timing | Compacting missing audio samples in the old decoding path can change the source clock. Model word times are estimates. The previous long camera log ends at 301 seconds. | Use the timeline-aware reader for post-production. Preserve original times. Keep capture release separate. |
| Reuse | Quick cleanup and saved editing duplicate some generation controls. The dashboard and in-room library serve different contexts. | One review path with access to the existing cut editor. No second media store, queue daemon or redesign of live controls. |
| Limits | Very large components (`StudioRoom` over 10k lines, `RecordingPanel` over 6k), signal and media processes, provider-specific model downloads, host tokens, temporary files and server budgets make broad changes risky. | Lazy-load the new workflow. Protect existing signed media access, FFmpeg scheduling, recording cadence, guest transfer, source data and live route boundaries. |
| Security | Initial production npm audit reported three high entries across react-router, its DOM wrapper and ws. Static BrowserRouter use differs from server rendering, but ws is a direct server dependency. | Update within supported majors, rerun audit, test SSR-independent navigation and sockets. See [security](SECURITY.md). |

Initial `npm test` with Node 22.19 and FFmpeg 8.1 passed 2,863 tests with two skips. This is a local baseline. Production configuration requires separate verification. Some existing browser tests seed transcript data and verify editing. They do not establish real speech recognition. See [the integration plan](AI_INTEGRATION_PLAN.md) and [test evidence](TESTING.md).

## Workspace changes since the baseline

[The implementation report](IMPLEMENTATION_REPORT.md) records the development evidence. The [integration plan](AI_INTEGRATION_PLAN.md) maps the new provider paths. Browser library version 2 remains the source of local projects. The new paid API routes have independent enablement, consent and owner checks. Registration alone does not verify the address. An optional PostgreSQL ledger saves only estimated amounts, months and opaque request digests. Legacy AI endpoints continue to use their existing policy. No new model runs on signaling or relay services.

The Colab option is an owner-initiated file exchange after capture. Studio packages the original bytes with per-block digests, or builds a local audio ZIP. The notebook can extract speech, run Faster Whisper with word times and optionally copy H.264 video or use NVENC. A matching JSON result becomes a local transcript project. An MP4 is a separate compatibility download. Studio never opens a public GPU endpoint. Camera capture, preview, browser media encoding, WebRTC and the server's live distribution continue independently if Colab is unavailable.
