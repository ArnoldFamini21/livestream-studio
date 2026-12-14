# LiveStream Studio

A browser production studio with local recording, guest media, broadcast tools, a media relay and an optional post-production workspace. See [architecture and baseline](docs/STUDIO_ARCHITECTURE.md), [integration design](docs/AI_INTEGRATION_PLAN.md) and [roadmap](docs/IMPLEMENTATION_ROADMAP.md).

## Local development

Use Node.js 22.19 or a compatible Node 24 installation, npm, a current desktop Chromium browser, FFmpeg and FFprobe. Run commands from the repository root. Keep local caches, dependencies, logs and builds on the designated project volume. On an ExFAT checkout use the workspace's storage wrapper for every shell invocation and `node --import tsx` in place of a socket-based TypeScript CLI.

```sh
npm ci
npm run -w shared build
npm run -w server build
npm run -w media-server build
```

Review [the environment template](.env.example). Set variables on the relevant processes. No Google account, database or provider key is required to try the local transcript on an imported file.

```sh
# API and signaling in one terminal
NODE_ENV=development PORT=3001 CLIENT_URL=http://localhost:5173 node server/dist/index.js

# Client in another terminal
VITE_TRANSCRIPT_WORKSPACE=true VITE_API_URL=http://localhost:3001 \
  VITE_WS_URL=ws://localhost:3001/ws VITE_INVITE_BASE_URL=http://localhost:5173 \
  npm run -w client dev -- --host localhost --port 5173
```

Open [local Studio](http://localhost:5173/?view=recordings). Select a take and **Edit transcript**, or **Import media**. For a private GPU session, choose **Google Colab → Original media** and follow [the notebook guide](docs/COLAB_SETUP.md). Studio only prepares a package. The owner authorizes each transfer and runtime. For an offline media workflow choose **This device → Generate transcript**. The first local run downloads model files. Click a passage, check the audio, correct text, save, and download subtitles or an editable text file. See [the recording guide](docs/MEDIA_PROCESSING.md) for storage, recovery and supported formats. This workspace is opt-in. It does not force a different live recorder.

For local relay, RTMP and media features also configure the separate media service, FFmpeg and matching client origins. Use [.env.docker.example](.env.docker.example) and [docker-compose.yml](docker-compose.yml) for the full Docker setup. Keep real broadcast destinations out of development and use the loopback checks in [testing](docs/TESTING.md). Existing provider integrations need their own credentials.

## Operations

- [Compute choices, model versions, cost and OpenAI opt-in](docs/COMPUTE_PROVIDERS.md)
- [Interactive private Colab handoff](docs/COLAB_SETUP.md)
- [Privacy, credentials and retention](docs/SECURITY.md)
- [Tests and offline benchmarks](docs/TESTING.md)
- [Staging, production gates and rollback](docs/DEPLOYMENT.md)
- [Implementation evidence and remaining work](docs/IMPLEMENTATION_REPORT.md)
