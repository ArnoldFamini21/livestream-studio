# Implementation report · 14 December 2026

## Executive summary

The first post-production workflow runs inside the existing recording library. Select a take or import a file, create a transcription job, review the timed result against the recording, correct a word or speaker and save it. Download source-timed SRT, VTT, TXT, Markdown or JSON. The existing cut and clip editor remains available. The local path needs no third-party media transfer, subscription or new server worker. Google Colab is the initial choice for the requested low-load workflow. The owner controls transfers, hardware and runtime deletion. No provider starts when the editor opens.

## Findings and architecture

The [baseline audit](STUDIO_ARCHITECTURE.md) covers the application and diagrams the live paths on `787952a`. Studio already records individual and program tracks, stores projects in the browser, transcribes with a Whisper worker and has non-destructive editing. Home lacked an end-to-end path from a saved recording to a corrected, downloadable transcript. Server catalog entries alone do not contain the recording. The [integration design](AI_INTEGRATION_PLAN.md) reuses the local audio reader, worker, library, API access policy and UI. It leaves WebRTC, signaling, RTMP, the SFU and live rendering outside the processing loop.

The new adapters inspect their eligibility, consume the same job configuration, receive an abort signal and report actual processing milestones. A Web Lock serializes execution across tabs. The v2 IndexedDB recording store binds a job to its source, verifies the active attempt and commits the result with the terminal status in one transaction. A revision check protects saved edits. Failed or interrupted work needs a deliberate retry. The manual job remains pending until a validated return arrives or its owner cancels it.

## Important files

| Area | Repository paths |
| --- | --- |
| Entry and UI | `client/src/components/HomePage.tsx`, `RecordingTranscriptEditor.tsx`, `TranscriptSetup.tsx`, `TranscriptReview.tsx`, `client/src/styles/transcript-workspace.css` |
| Job state and source | `client/src/hooks/useRecordingLibrary.ts`, `client/src/utils/recordingLibraryStorage.ts`, `recordingTranscriptProject.ts`, `transcriptProcessing.ts`, `transcriptRunner.ts` |
| Execution | `client/src/utils/transcriptProviders.ts`, `localTranscription.ts`, `transcriptionWindows.ts`, `recordingTranscription.ts`, `colabTranscription.ts`, `client/public/studio-transcribe.ipynb` |
| Review and output | `client/src/utils/transcriptEditing.ts`, `transcriptCleanup.ts`, `transcriptReview.ts`, `editListExport.ts` |
| Optional server processor | `server/src/index.ts`, `routes/transcriptCompute.ts`, `services/transcriptCompute.ts`, `services/transcriptBudget.ts`, `services/aiAccess.ts`, `services/transcription.ts` |
| Checks | `client/test/transcriptProcessing.test.ts`, `client/test/transcriptProviders.test.ts`, `server/test/transcript-compute.test.mjs`, `e2e/transcript-workspace.test.mjs`, `scripts/transcript-qa.py`, `scripts/transcript-long-check.py` |
| Setup | [README](../README.md), [environment template](../.env.example), [security](SECURITY.md), [providers](COMPUTE_PROVIDERS.md), [testing](TESTING.md), [deployment](DEPLOYMENT.md), workspace manifests and npm lockfile |

## Verified workflows

1. Captured a real 21.2 s Studio program with synthetic speech and a test camera. Opened the saved take in Recordings and produced an original-media package with block checksums. Also exercised the speaker track, ordinary media import and audio-only ZIP path.
2. Ran the processor in an approved private Google session. The returned JSON passed the job ID, manifest, model and timing checks. An offline browser replay reused the exact source and hosted JSON. No second inference was needed. It loaded 65 word timings and nine subtitle cues.
3. Selected a passage to seek the player, changed “3.” to “three.” at 13.64–14.10 s, assigned the speaker “Host”, saved, reloaded and downloaded all five formats. The source word and times remained available. The standalone local demonstration includes the returned MP4 and actual exported files.
4. Tested wrong input, upload permission, duplicate execution, network failure, cancellation, interrupted work and removal on disposable recordings. Back up the original before deleting it. Jobs, corrections and exports are per browser and site.

Use the [step-by-step recording guide](MEDIA_PROCESSING.md) or reproduce the demonstration with the [offline fixtures](TESTING.md). Generated recordings, downloads, diagnostics, browser profiles and model files are local test artifacts excluded from the repository.

## Test evidence

Tests ran on an Apple M1 Mac with isolated browser profiles, synthetic input and a disposable PostgreSQL instance. The baseline suite passed 2,863 checks and skipped two tests requiring PostgreSQL. Dependency updates stayed within the supported major versions.

| Command or check | Result |
| --- | --- |
| `npm ci --prefer-offline --no-audit --no-fund`, then `npm audit` | Clean install. Baseline audit found six issues. Final audit found zero. |
| `npm run lint` and `npm run build` | Passed, including the client build with `VITE_TRANSCRIPT_WORKSPACE=true` |
| `npm test` with disposable PostgreSQL | 2,905 passed. 96 shared, 1,985 client, 368 signaling, 356 media server and 100 scripts. No skips. |
| `node --import tsx --test` for the six transcript and export test files | 48 passed |
| `node --test server/test/transcript-compute.test.mjs server/test/ai-access.test.mjs server/test/transcription.test.mjs` | 17 passed without a database. The database integration case ran in the full PostgreSQL suite. |
| `python3 -B scripts/transcript-qa.py validate` | Passed package, hardware and 225 word-distance comparisons |
| `python3 -B scripts/transcript-long-check.py` | Bounded speech-window checks at two hours, three hours and just below four hours preserved every input sample. |
| `node --test e2e/transcript-workspace.test.mjs` with the [documented fixtures](TESTING.md) | Exercised actual Chromium capture, local speech recognition, offline notebook processing, downloads and recovery. The optional hosted replay also passed in a fresh profile. |
| `STUDIO_TEST_LONG=1 node --test --test-name-pattern='three-hour media' e2e/transcript-workspace.test.mjs` with the offline fixtures | Passed. Imported, hashed, prepared, extracted, transcribed and reimported a three-hour MP4. Selected a late passage in the player and exported SRT. The first generated file had audio ending 8.4 s early. The corrected fixture mixes against an explicit three-hour silent track. |

## Colab and OpenAI status

| Boundary | Evidence |
| --- | --- |
| Subscription and allowance | The owner was signed in with Google AI Pro. The official CLI showed an available balance, a T4 compute-unit rate during the test and zero active assignments at the end. Grant size, renewal, exact charge and future capacity remain unverified. |
| Colab authentication | The owner explicitly authorized temporary Google Auth Library access through the official CLI. Its account-level scope included managing assignments and subscription settings. No subscription change was made. The check kept no refresh token. Studio has no Google authorization or server-side runtime credentials. |
| Discovery | Separate v1beta subscription and runtime-spec requests returned HTTP 403 for this identity. The CLI path worked. No direct Studio-to-Colab or MCP lease integration was established. |
| Runtime execution | A first T4 assignment exposed a missing CUDA 12 cuBLAS dependency. It was stopped. On a second short, separately approved assignment, the notebook processor ran on a Tesla T4 with 15,360 MiB, CUDA float16 and hardware NVENC. No claim about an L4, A100, G4, TPU, continuous three-hour performance or a full notebook UI run. |
| Transfer and validation | The CLI uploaded a 2,733,402-byte synthetic package. The processor verified the original source and returned 65 timed words and a 2,201,430-byte 1080p H.264/AAC MP4. Both artifact hashes matched. Studio accepted the returned JSON. No private recordings were uploaded. |
| Cleanup | The checks stopped only their own test runtimes. Google reported no active runtime after cleanup. Account-level consent can remain until the owner reviews it. |
| Interactive operation | Choose an eligible private runtime, review its cost, authorize the package, run the notebook, download the JSON and disconnect and delete that dedicated runtime. Studio cannot attest manual runtime claims. See [Colab setup](COLAB_SETUP.md) for official references, scope investigation and recovery. |
| OpenAI | The new routes require server enablement, explicit entitlement, matching consent and a known rate before forwarding audio. HTTP tests used a simulated upstream. No production key, balance, paid inference, accuracy, charge or refund was verified. |

Use Colab only as an interactive, owner-controlled environment. Keep persistent workers, public serving, broadcasting and autonomous scheduling elsewhere. Confirm applicable Google policy and account eligibility before a direct integration. Do not reuse unrelated OAuth grants.

## Performance and accuracy

| Workload | Observed result |
| --- | --- |
| Colab T4 · 21.2 s synthetic Studio program | Faster Whisper 1.2.1 tiny, CTranslate2 4.9.3, float16, Python 3.13.18, FFmpeg 6.1.1. Packages took 6.63 s. Model and library initialization took 13.21 s. The speech inference step took 0.83 s. The remote script including encoding took 33.21 s. Overall about 50 s with runtime setup, transfers and shutdown. No isolated transfer timing. The 157 MiB GPU sample after inference does not measure peak memory. |
| T4 export | 643 video frames. FFprobe confirmed 1080p H.264 and AAC, monotonically ordered timestamps, a maximum packet gap under 44 ms and 36.4 ms endpoint drift on this clip. This is a container check. Visual speech alignment requires separate playback review. |
| Apple M1 CPU · 300 s synthetic repeated English | Faster Whisper tiny, int8, two threads. Initialization 0.79 s, validation 0.024 s, model load 0.82 s, recognition 68.55 s, total 70.19 s. No network transfer. Real-time factor 0.234. Peak process RSS about 734 MiB. Normalized word error rate was 22 / 828 or 2.66%. Repeated speech limits generalization. |
| Apple M1 CPU · three-hour sparse-speech MP4 | 39,438,066 bytes. 324,000 video frames. Only four short periods of synthetic speech, the rest silence. The editor measured 10,800.064 s including codec padding. Offline notebook processor took 35.64 s with silence detection and tiny int8. Speech processing accounted for 30.41 s. 144 words and 18 subtitle cues. First words began 0.34–0.38 s before the synthetic markers at 5, 3,605, 7,205 and 10,780 s. The browser round trip took 45.18 s. This verifies timestamp handling with sparse speech. It cannot predict continuous-speech speed, real multi-gigabyte transfer time or live endurance. |

A separate 60-second live loopback check of the studio shared by both branches reached a local RTMP receiver. The host drew 1,833 program frames in 60.53 s, and the guest received the live notification with zero duplicate program draws. The server backup held 65.169 s of video, including connection setup, matching the receiver video duration. The maximum video packet gap was 74 ms and drift was 24.83 ms. FFmpeg also warned that some watch-page HLS packet durations were unknown. HLS viewer timing was outside this check.

The two hardware checks differ in input length, package, timing boundaries and setup. The short hosted result supports trying T4 for an economical pilot. L4 remains the configurable preference requested for Studio. No relative speed, longer job cost or availability is inferred. The repeatable suite includes 5, 30 and 60 minutes. There are no completed 30 or 60 minute inference benchmarks, no authorized mixed-language reference recordings, and no human quality assessment on real sermons.

## Cost, security and limitations

The owner approved up to five minutes from an existing Google allowance. The two checks used about 47 and 50 seconds respectively, including setup, transfers and cleanup. At the reported 1.32 compute units per hour, 97 seconds at a constant rate would be approximately 0.036 units. Only Google can confirm the debit. The displayed balance was unchanged at its shown precision. Actual allocation time, rounding and billing lag may differ. No purchase, subscription change, OpenAI inference, new infrastructure or paid fallback occurred. Local work consumes CPU, RAM, energy, model download bandwidth and storage. OpenAI billing, Colab allowance, network egress, storage and any dedicated GPU costs are separate. See [provider rates, model retirement and controls](COMPUTE_PROVIDERS.md). An optional PostgreSQL guard bounds reserved estimates for the two workspace routes in UTC calendar months. It cannot determine actual invoices or account-wide spend. Audio never falls back to a paid provider automatically.

An owner should rotate any exposed credential before use. The local library is private to a browser profile and origin. It has no server-side project ACL or cross-device synchronization. Back up original takes. Do not share packages or sensitive recordings without authorization. Desktop Chrome is the verified environment. A narrow viewport does not establish mobile-device performance. Word timings and confidence are model estimates. Speaker labels are manual. Human review is still required for names, quotations, code switching and translation. Automatic diarization, hosted compute orchestration, a full publication editor and later [roadmap stages](IMPLEMENTATION_ROADMAP.md) remain open.

## Deployment readiness

The owner authorized publishing this workspace. The website build reads `STUDIO_TRANSCRIPT_WORKSPACE` and needs an explicit `true` to show the new controls. Google processing remains interactive. No OpenAI billing or direct Google account automation is required. Deployment is gated by the existing checks and active-broadcast hold. Use the workflow result and post-release smoke check for live status.

Keep the opt-in camera encoder disabled until two complete consecutive 20-minute takes pass the independent recording criteria. The existing streaming service carries live traffic. The owner’s camera, microphone, preview, program compositing and upload still consume local resources. A long media-file test is not evidence of a lag-free three-hour broadcast. [Staging and rollback](DEPLOYMENT.md) covers both build flags and the paid provider boundary.

## Next recommended milestone

Rehearse one representative three-hour private program with the intended host hardware, server backup and a recoverable local copy. Measure frame gaps, audio alignment, upload throughput, disk space, CPU and the time to recover the last minute. Use approved synthetic media first. Include a controlled disconnect. Run a subsequent interactive GPU transcription only under an approved compute budget.
