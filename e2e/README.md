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
1080p program canvas. Each file must cover the requested duration with monotonic
packet timestamps and gaps of at most one second. The absolute A/V start offset,
end offset, and change over the take must each be below 40 ms. The evidence
includes the encoded dimensions and timing of each track. Decoded cues measure
content sync separately.

By default each seat runs in its own Chromium process with a separate profile.
Set `SOAK_SHARED_BROWSER=1` to use three isolated contexts in one browser when
comparing contention on a single machine. Add `SOAK_DISTINCT_CAMERAS=1` to
give each seat its own Chromium camera. Studio selects `fake_device_0` for
the host and `fake_device_1` and `fake_device_2` for the two guests in prejoin.
The report verifies each live recording source against its selected device
label, 1280×720 dimensions and 30 fps. All recording checks still apply.
Set `SOAK_CAMERA_Y4M` to an existing progressive 1280×720, 30 fps I420 Y4M
file for a short comparison with Chromium’s generated camera animation.
The browser loops its frames through the native camera capture device. Each
seat must record the selected device with its matching name, device ID, frame
rate and dimensions. The result includes the fixture details and the three
camera tracks. Use the same seat count, build and recording duration to compare
the original camera’s delivered-frame counters, file packet gaps and CPU load.
To replay two seconds of an earlier 720p camera take with the same picture content:

```sh
ffmpeg -nostdin -ss 1 -i "previous-camera.mp4" -t 2 -an -vf fps=30 \
  -pix_fmt yuv420p -f yuv4mpegpipe "camera-720p.y4m"
SOAK_CAMERA_Y4M="camera-720p.y4m" SOAK_SHARED_BROWSER=1 SOAK_SECONDS=35 \
  VITE_RECORDING_ENCODER=paced-h264 npm run test:recording-soak
```

For the paced H.264 build, select `paced-h264` in the CI recording encoder list
or set `VITE_RECORDING_ENCODER=paced-h264` for both the local build and the run.

For decoded content sync, build the local client with `VITE_RECORDING_ENCODER=paced-h264`
and run `node e2e/recording-paced-cues.mjs` on a Chromium machine with H.264/AAC
recording support. The fixture joins a normal host room and sends a 720p camera
and a 48 kHz microphone three flashes and pulses with matching source timestamps.
It decodes both the completed isolated camera and the 1080p program recording from browser storage. The largest
absolute offset and the change in offset must each stay below 40 ms.
`CUE_CHECK_CONTROLS=1` adds cues during toolbar mute and pause, then checks
that the audio drops out during mute and both tracks omit the paused cue.
The original source times, straight-through control, both saved recordings
and cue results are saved under `E2E_ARTIFACT_DIR`.

Set `CUE_SPAN_SECONDS=180` to measure seven cues distributed over three minutes.
Whole spans from 120 to 240 seconds are supported. With `CUE_CHECK_CONTROLS=1`,
five audible cues remain for sync comparisons. The report lists the signed
flash-to-tone offset in the source, program and isolated camera for each cue.
The longer check also requires each source flash and tone block to reach its
generator within one camera-frame interval. To exercise the H.264/Opus candidate,
use the corresponding local build:

```sh
CUE_SPAN_SECONDS=180 CUE_CHECK_CONTROLS=1 VITE_RECORDING_ENCODER=webcodecs-h264-opus \
  node e2e/recording-paced-cues.mjs
```

To qualify a fragmented MP4 with H.264 video and Opus audio, use
`VITE_RECORDING_ENCODER=webcodecs-h264-opus` for the client build and soak.
This profile draws each fresh camera frame onto a recording canvas, uses the device microphone
for camera recordings, and flushes both encoders after Stop. The program keeps
the Studio audio mix. The setup checks hardware H.264 output with a synthetic
frame before accepting live input.

The soak reports browser long tasks, full-canvas paint cadence, draw call time,
chunk dispatch gaps, and pending writes and hashes. Each seat also samples the
active ISO camera’s matching WebRTC `media-source` frame counter once per second
with a limit of 1,300 samples. In paced mode the report distinguishes the camera
input track from the recorded canvas and identifies the capture path. Compare
deltas only within one peer and source id.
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

To check which pictures survive Stop, build the client with
`VITE_RECORDING_ENCODER=webcodecs-h264-opus` using the loopback build above. Run:

```sh
SOAK_FRAME_WITNESS=1 SOAK_SECONDS=35 SOAK_DISTINCT_CAMERAS=1 SOAK_SHARED_BROWSER=1 \
  SOAK_ARTIFACT_DIR=output/frame-witness VITE_RECORDING_ENCODER=webcodecs-h264-opus \
  npm run test:recording-soak
node e2e/recording-frame-witness-report.mjs output/frame-witness/result.json --require-final-pictures
```

The diagnostic is limited to 120 seconds. It stamps each real camera draw and
completed program paint with an ID, records the source IDs and paint times at
each recorder's Stop, and observes the timestamps entering and leaving the video
encoder. It keeps the ordinary qualification checks active. Once the four
checksum-verified video files are available, the offline command works even if
the soak failed a timing check. It uses FFmpeg and FFprobe to read each saved
frame's ID and writes `frame-witness-report.json` beside the result. The flag
requires the final saved picture on every track to match the last input paint.
The report also shows how old each picture was at Stop and the saved video and
audio endpoints. Camera source timestamps and page-clock paint times have
different time origins; only intervals within each clock are compared.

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

## Verify a live program and its server backup

Build the matching shared, signaling and media services. Point the client at
the loopback media server on port 3382. Use a unique output directory and
ensure there is room for the backup and browser profiles.

```sh
npm run -w shared build
npm run -w server build
npm run -w media-server build
VITE_API_URL=http://localhost:3001 VITE_WS_URL=ws://localhost:3001/ws \
  VITE_MEDIA_HTTP_URL=http://localhost:3382 VITE_MEDIA_WS_URL=ws://localhost:3382/rtmp \
  VITE_RECORDING_ENCODER=webcodecs-h264-opus npm run -w client build
STUDIO_LIVE_SECONDS=60 node --test e2e/live-endurance.mjs
```

The test uses the real UI, a local RTMP receiver and the server's stream-copy
MP4. It checks backstage return pacing, that the guest receives the live
signal without drawing a second program, continued receiver progress, the
backup download action and the file's codec, dimensions, packet gaps and
40 ms audio/video limits. The microphone and camera inputs are synthetic. No real
channels, external accounts, storage credentials or GPU services are used.

The default is one minute. A two-hour or three-hour rehearsal uses 7200 or
10800 seconds of real time. Get approval for the load first. A 4.5 Mbps video
plus 160 kbps audio stream needs roughly 6.3 GB for three hours before
container overhead. Size the test volume with headroom. The configured
server backup cap and disk space still apply. This check runs just the host,
one guest and one destination on one computer. It cannot qualify a different
network, private production storage or the separate three-person recording
tests.
