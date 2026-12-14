# Studio test and benchmark guide

Use an isolated checkout, disposable credentials and authorized fixtures. Never point the recording or transcription tests at production. Run from the repository root using the storage policy for the workstation. Keep browser profiles, model caches, generated audio and artifacts under the designated project volume. The test harness launches isolated browser contexts, strips ambient service credentials and blocks non-loopback access. The offline recognition test fulfills approved model file URLs from disk.

## Static checks and workspace suites

```sh
npm ci
npm audit
npm run -w shared build
npm run lint
npm test
npm run build
node --import tsx --test --test-concurrency=1 client/test/transcriptProcessing.test.ts client/test/transcriptProviders.test.ts client/test/localTranscription.test.ts client/test/recordingTranscription.test.ts client/test/editListExport.test.ts
node --test server/test/transcript-compute.test.mjs server/test/transcription.test.mjs server/test/ai-access.test.mjs
python3 -B scripts/transcript-qa.py validate
```

Set `FFMPEG_BIN` and `FFMPEG_PATH` to the installed FFmpeg binary if using a system installation. Supply FFprobe on PATH. Tests using an optional PostgreSQL fixture require a disposable test database. Never supply a live database URL. The local transcript workspace uses IndexedDB. The optional monthly OpenAI guard uses PostgreSQL. Set `STUDIO_TEST_DATABASE_URL` only for a disposable database. Its integration test creates an isolated schema, a real Studio session, parallel reservations and a fresh database connection, then removes its own test schema. Transcript service tests exercise a real in-process HTTP listener and middleware with both a test account resolver and a real database-backed session when enabled. They simulate upstream OpenAI responses. Job, WAV validation, notebook corruption, cancellation and retry tests have no paid dependencies.

## Browser checks

Use a local Chromium installation with the codecs required by the selected encoder. On macOS the harness prefers the installed Chrome. `E2E_CHROMIUM_PATH` overrides it. Keep ports 3001 and 5199 available. The following builds target the isolated harness.

```sh
export VITE_API_URL=http://localhost:3001 VITE_WS_URL=ws://localhost:3001/ws
export VITE_MEDIA_HTTP_URL=http://localhost:3001 VITE_MEDIA_WS_URL=ws://localhost:3001/rtmp
export VITE_INVITE_BASE_URL=http://localhost:5199 VITE_TRANSCRIPT_WORKSPACE=true
export VITE_RECORDING_ENCODER=webcodecs-h264-opus
npm run build
npm run test:e2e
```

Run the browser suite serially. The workspace tests generate a local WAV, exercise import rejection, signed-in access denial, package creation, interrupted processing, lock contention and recovery. Optional integration tests use the real model caches and generated speech described below. A skipped optional test is not a pass. The rest of the [browser qualification guide](../e2e/README.md) covers the live production, audience and relay fixtures.

For a baseline build set `VITE_TRANSCRIPT_WORKSPACE=false` and choose the target recording encoder before rebuilding. The transcription suite skips itself when the new client is disabled. Check that the prior editor opens existing projects. Never infer the release encoder from a browser that fell back to another codec.

## Authorized synthetic speech and isolated models

The reference fixture is synthetic English speech. Use a standard installed macOS system voice, or supply equivalent approved test speech. Use FFmpeg to create a mono WAV compatible with Chromium's virtual microphone, two import formats and the resampled benchmark input.

```sh
d="$PWD/output/qa/speech"
mkdir -p "$d"
printf '%s\n' 'Welcome to our study today. We are reading the book of John. Please open your Bible to chapter three. After we read the passage together, we will talk about what it means to love our neighbors.' > "$d/lesson.txt"
say -v Samantha -f "$d/lesson.txt" -o "$d/lesson.aiff"
ffmpeg -nostdin -i "$d/lesson.aiff" -ar 48000 -ac 1 -c:a pcm_s16le "$d/lesson.wav"
ffmpeg -nostdin -i "$d/lesson.wav" -c:a libmp3lame "$d/lesson.mp3"
ffmpeg -nostdin -f lavfi -i testsrc2=size=640x360:rate=24 -i "$d/lesson.wav" -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest "$d/lesson.mp4"
ffmpeg -nostdin -i "$d/lesson.wav" -ar 16000 -ac 1 -c:a pcm_s16le "$d/lesson-16k.wav"
```

The first setup needs public package and model downloads. No media is sent. Use a compatible Python, set the external cache paths and install isolated binary wheels. On an ExFAT project, `--target` avoids environment symlink requirements. For a fresh model cache use the existing package download tools, with the same cache root as the benchmark.

```sh
export STUDIO_TEST_MEDIA="$PWD/output/qa/speech"
export STUDIO_TEST_PYTHON="$(command -v python3)"
export PYTHONPATH="$PWD/output/qa/whisper-python"
export HF_HOME="$PWD/output/qa/huggingface" HF_HUB_DISABLE_XET=1 HF_HUB_DISABLE_TELEMETRY=1
export HF_HUB_CACHE="$HF_HOME/hub" HF_XET_CACHE="$HF_HOME/xet"
export STUDIO_TEST_MODEL="$PWD/output/qa/whisper-tiny_timestamped"
export OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
uv pip install --python "$STUDIO_TEST_PYTHON" --target "$PYTHONPATH" --only-binary=:all: 'faster-whisper==1.2.1' 'ctranslate2==4.9.3'
"$STUDIO_TEST_PYTHON" -B - <<'PY'
import os
from faster_whisper.utils import download_model
from huggingface_hub import snapshot_download
download_model("tiny", cache_dir=os.environ["HF_HUB_CACHE"])
snapshot_download("onnx-community/whisper-tiny_timestamped", local_dir=os.environ["STUDIO_TEST_MODEL"],
    allow_patterns=["config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json",
                    "preprocessor_config.json", "onnx/encoder_model_quantized.onnx",
                    "onnx/decoder_model_merged_quantized.onnx"])
PY
E2E_ARTIFACT_DIR="$PWD/output/qa/demo" node --test --test-concurrency=1 e2e/transcript-workspace.test.mjs
```

The Studio recording test uses a real browser microphone fixture, saves the tracks, reopens a take in the library and runs the browser Whisper worker on CPU. It checks playback seeking, corrections, persistence, responsive layout and original-timing exports. The default is the program mix. Set `STUDIO_TEST_TRACK=participant` to test the individual speaker track. Set `STUDIO_TEST_SAVE_TAKE=1` to keep a local copy of the generated recording alongside the transcript for manual QA. Only use this on synthetic speech. The offline tests pass real original-media and audio ZIP packages through the pinned notebook processor on the local CPU and import the results. A separate test inspects the ZIP manifest and checksums. It does not contact Google, authorize a runtime or measure GPU billing. The script reads only the named processor cell from the version-controlled notebook. Never run it against a checkout you do not trust.

## Long inputs

With the same synthetic fixture, caches and local build, run the following separately. The Python check feeds deterministic samples through every window for two, three and nearly four hours, checks that no frame is lost or duplicated, and tests missing CUDA support offline. The browser check generates an actual three-hour 720p MP4. It loops a low-complexity pattern, places synthetic speech near the start, at both hour marks and close to the end, and keeps the intervening audio silent. Allow space for the source, package, temporary PCM and WAV. Only the offline CPU processor is used.

```sh
"$STUDIO_TEST_PYTHON" -B scripts/transcript-long-check.py
STUDIO_TEST_LONG=1 E2E_ARTIFACT_DIR="$PWD/output/qa/long" \
  node --test --test-name-pattern='three-hour media' e2e/transcript-workspace.test.mjs
```

This exercises file import, package creation, extraction, the silence detector, source offsets, seeking to late speech and SRT hour fields. It cannot establish a three-hour live recording, uninterrupted network operation, general speech accuracy, Google transfer limits or sustained GPU performance.

## Replaying a hosted result offline

An optional check takes an owner-approved synthetic fixture from a prior CLI run. It requires the saved waiting job as `job.json`, the exact `program.studio` source package, the unmodified `studio-words.json` download and `studio-evidence.json` with its remote SHA-256 in `words.hash`. Use only small synthetic recordings. The artifacts are private, excluded from the repository and never fetched from a third party.

```sh
STUDIO_TEST_HOSTED_DIR="$PWD/output/qa/hosted-retest" E2E_ARTIFACT_DIR="$PWD/output/qa/replay" \
  node --test --test-name-pattern='hosted GPU result replay' e2e/transcript-workspace.test.mjs
```

The runner verifies block and manifest digests, restores the matching waiting job and source to a fresh test profile, then uses the application's import, playback, editing and download controls. It cannot provision hardware or prove a new GPU run.

## Repeatable CPU benchmark

```sh
for minutes in 5 30 60; do
  "$STUDIO_TEST_PYTHON" -B scripts/transcript-qa.py benchmark \
    --minutes "$minutes" --source "$STUDIO_TEST_MEDIA/lesson-16k.wav" \
    --reference "$STUDIO_TEST_MEDIA/lesson.txt" --model-cache "$HF_HUB_CACHE" \
    --output-dir "$PWD/output/qa/benchmarks" --language en --threads 2 --model tiny || break
done
```

Each run uses a fresh process. The script repeats complete phrases with silence to the requested duration and generates a deterministic audio workload. It measures initialization, local manifest validation, model loading, actual inference, serialization and total time. Timing excludes fixture generation, model download, scoring and terminal output. Transfer time is zero for local offline input. Dedicated GPU memory and unit use remain unknown unless independently measured. Reports record only aggregate counts, configuration and an audio digest. Choose a new directory for a repeat.

The processor total runs from processor import through serialization. It excludes synthesizing the fixture and scoring. The JSON report separates those durations, the size of the package and the serialized output. On macOS and Linux the process peak is resident memory in MiB before scoring. It includes fixture preparation. GPU memory and compute units are unknown unless measured independently.

Word error rate uses case-folded Unicode word tokens with punctuation omitted and exact word edit distance divided by the reference length. A repeated synthetic passage tests timing, load and gross accuracy. It does not represent real long-form discourse. Review a short authorized sample against playback and transcript text as well. Supply authorized Taglish audio and an exact bilingual reference with `--language auto` before making mixed-language claims. GPU comparisons require explicit owner approval and separate hardware, usage, and memory evidence. The script defaults to CPU and refuses GPU requests without an extra confirmation flag.

## Camera release checks

Keep recording measurements isolated from model inference and build workloads. Run the 35-second preflight, two full 1,200-second takes and the decoded flash/tone exercise on the same candidate. Record selected camera sizes, all track hashes, reconnection, elapsed durations, start/end offsets, drift and maximum video gaps. A successful time delay alone does not qualify. Use [the recording harness procedures](../e2e/README.md) in the camera branch and retain each run's own artifact directory. See the [implementation report](IMPLEMENTATION_REPORT.md) for executed results, skips and failures.
