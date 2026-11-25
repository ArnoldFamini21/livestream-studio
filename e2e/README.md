# Browser qualification

`npm run test:e2e` runs the built React app and signaling server with real
Chromium, fake camera/microphone devices, independent host/guest/viewer profiles,
and the CSP read directly from `client/public/.htaccess`. Only loopback HTTP and
WebSocket API origins are added to the production policy. No paid services or
production credentials are used. Non-local HTTP requests are blocked.

Build the local target first (all four variables keep optional media probes on
loopback; the signaling health response correctly marks media-server features
unavailable):

```sh
npm run -w shared build
npm run -w server build
VITE_API_URL=http://localhost:3001 VITE_WS_URL=ws://localhost:3001/ws \
  VITE_MEDIA_HTTP_URL=http://localhost:3001 VITE_MEDIA_WS_URL=ws://localhost:3001/rtmp \
  npm run -w client build
npm run test:e2e
```

On the owner's Mac, run each command through the workspace `.x9/run.sh` wrapper
with no login shell. The harness uses `/Applications/Google Chrome.app` directly,
with every profile, download, cache, log and screenshot under `output/e2e` (or
`E2E_ARTIFACT_DIR`). Profiles are unique to each run and removed at teardown.
`E2E_CHROMIUM_PATH` selects another installed Chromium executable. There is no
Playwright daemon or Unix socket on ExFAT. On Linux, install the pinned browser
with `npx playwright-core install --with-deps chromium`; CI does this before the
browser job. The browser dependency is development-only and adds no client
bundle bytes.

The suite checks admission and green-room media privacy, a playing backstage
program return, the on-screen chat overlay (a public message appears, a backstage one does not), stage transition, watch-page voting, saved custom layouts,
portrait canvas dimensions, the server-confirmed talkback badge, a 30-second
recording with non-empty OPFS tracks, responsive screenshots, and explicit/tab
close departure timing. Separate suites verify anonymous error grouping and the
watch-page viewer workflow, including chat attribution, on-screen approval,
private studio chat, reactions, Q&A, viewer blocks and unblocking. Assertions wait for application state and browser events;
there are no fixed UI sleeps. A failed scenario stops dependent scenarios, saves
the last screenshots/accessibility trees, and closes the test processes.

The owner gate is disabled only in the isolated test server's environment. The
suite does not alter production gates, TURN admission, or HMAC rules. It does not
qualify real cameras, hardware A/V synchronization, restrictive networks, TURN,
SFU capacity, RTMP, HLS playback, or Safari/mobile browser engines. The 390-wide
screenshots exercise responsive Chrome layout, not a physical phone.

For parallel local diagnostics, `startHarness` accepts `apiPort`, `port` and
`distDir`; build that directory with matching Vite endpoints. An explicitly set
`E2E_REUSE_SERVER=1` can share already-running local servers, but is rejected in
CI. CI always starts and verifies its own isolated server.

`npm run test:recording-soak` defaults to 20 minutes with three participants and
requires `ffprobe` on PATH (or `FFPROBE_PATH`). `SOAK_SECONDS=35` is a development
smoke run and reports `qualification: false`. The host picker returns a native
OPFS directory, so capture, folder writing and peer transfer use the production
paths. Passive hashes of original chunks are compared byte-for-byte with host
files. The soak selects the real 720p camera preset and retains the production
1080p program canvas; actual track dimensions and rates are included in evidence. Analysis checks encoded timestamps, gaps up to one second and net A/V duration
drift below 40 ms; fixed initial offsets are reported separately. This does not
prove lip-sync with real hardware. See `e2e/recording-soak.mjs` for output and
parallel-build settings.

The soak reports browser long tasks, full-canvas paint cadence, draw call time,
chunk dispatch gaps, and pending writes and hashes. Each seat also samples the
active ISO camera’s matching WebRTC `media-source` frame counter once per second
with a limit of 1,300 samples. Compare deltas only within one peer and source id.
Missing samples, peer changes and counter resets are visible in the evidence.

Browser event, sample request and write times share a page clock. Add the page’s
`resources.timeOrigin` to compare seats. To correlate a gap in an encoded track,
add its time from the first packet to the recorder’s `startRequested`. The exact
encoder start can fall later, so use this mapping as an estimate.

To compare browser-local capture against host-folder collection, use the same
loopback build and run `SOAK_BROWSER_LOCAL=1 SOAK_SECONDS=35 npm run test:recording-soak`.
All three seats use their native recorders and browser storage. This diagnostic
skips the forced reconnect and checks that RTC recording collection stays off.
After Stop it downloads the seven originals from each seat's browser storage
and applies the same checksum, resolution, and packet checks. `result.json`
reports `captureDestination: "browser-local"` and `qualification: false`. For a
matched comparison with a folder run that forces reconnect, compare camera
samples from before the reconnect window.

For an encoder comparison, `SOAK_SECONDS=20 node e2e/recording-isolation.mjs`
records a single 720p camera and then a single 1080p canvas with one scaled
camera and a Web Audio mix. It verifies source chunks after saving. These
baselines exclude the studio layout, simultaneous encoders, and guest transfer.
Use `ISOLATION_CODEC=vp8` for the alternate codec. For a short run of the real
three-seat capture, `SOAK_COMPARE_VP8=1 SOAK_SECONDS=35 npm run test:recording-soak`
exercises the existing VP8 fallback. Use `SOAK_COMPARE_H264=1` with the same
short duration to exercise native H.264/AAC support, requiring chunks from
each video recorder before Stop with the same packet checks. Full qualification
rejects both overrides.

Build and run with `VITE_RECORDING_ENCODER=browser-drain` to measure a bounded
pause before native Chromium video recorders stop. The original packet and
checksum limits apply. In CI, select `browser-drain` in `recording_encoder`.

Build and run with `VITE_RECORDING_ENCODER=program-hardware-h264` to try
H.264/AAC MP4 for the 1080p program at its normal bitrates. The client requests
`avc3` from Chromium's MediaRecorder so H.264 parameter sets can change during
a take. It probes the matching H.264 profile in WebCodecs with `avc1` and
`prefer-hardware`. MediaRecorder chooses its own encoder.
If either check or the H.264 recorder constructor fails, the client tries its
usual program recorder. When the soak's capability probe succeeds, the soak
requires the matching program MIME type, at least two nonempty data events
before Stop, and H.264/AAC streams in the saved file.

To measure outbound camera encoding alongside the saved recording, run the same
35-second build with `SOAK_MESH_PROBE=observe`, then with `single` or
`prefer-h264`. The latter modes, respectively, request one camera encoding per
peer or prefer H.264 on camera transceivers that request multiple layers.
`result.json` includes the negotiated codec, active layers, dimensions, frame
counts, and encoding time for each outbound video stream. These short
experiments use the same recording checks and cannot qualify a release.

For frame-level diagnosis, `SOAK_TRACE=1` with a short `SOAK_SECONDS` records
each seat's Chromium trace (camera buffers in the browser process, recorder
intake, every encode with its media timestamp, and recorder start/stop marks)
to `trace-<seat>.json`. `node e2e/recording-trace-analysis.mjs ARTIFACT_DIR`
then separates frames lost at the source, rejected by the recorder's encoder
queue, and encoded but missing from the file. Every soak also samples
`MediaStreamTrack.stats` for each recorded input (frames produced, delivered
and discarded). `SOAK_PROGRAM_MIME` overrides only the program recorder's type
for a short comparison and cannot qualify a release.

The existing CI workflow also has an optional `recording_soak` manual input.
It runs a 35-second preflight followed by two consecutive 1,200-second takes
on the same Linux runner. All use real browser capture, native OPFS folder
writes and RTC transfer. The job retains all results, including the second
long take when the first fails. JSON, logs and screenshots are retained for
seven days.
Raw captures remain on the ephemeral runner. This provides a repeatable Linux check when native Chrome OPFS on the
owner's ExFAT volume stalls. A green Linux result does not establish external
SSD throughput or qualify the owner's actual camera and network.

The former untracked `output/*.mjs` browser experiments used a stale absolute
checkout path. Their reusable persistent-browser, fake-media, snapshot and OPFS
inspection pieces now live here; `output/` is exclusively generated evidence.
