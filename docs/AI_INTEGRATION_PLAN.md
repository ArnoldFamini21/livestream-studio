# Post-production integration plan

## Boundaries for the first slice

```mermaid
flowchart LR
  A["Recordings · local take or imported media"] --> B["Read and validate audio"]
  B --> C["Transcription job · browser library"]
  C --> D["This device · Whisper worker"]
  C --> E["Interactive handoff · WAV and manifest"]
  C --> F["Authorized OpenAI request · server"]
  E --> G["Owner runs notebook, downloads JSON"]
  D --> H["Validate source and timed words"]
  G --> H
  F --> H
  H --> I[("Transcript project and completed job")]
  I --> J["Review, correct, seek and export"]
  I --> K["Existing cut editor"]
```

1. Work entirely from a user-selected local Blob. Keep the existing library schema compatible. Metadata-only cloud rows need a local copy. No generic URL retrieval or automatic upload.
2. Give a job a stable source identity, operation, provider, preferences, state, real progress, attempt counter and timestamps. Use the existing browser database so offline work and error recovery survive reload. Bind completion to the active attempt and saved media. Delete job data with the session. No transcript text in telemetry or cloud metadata.
3. Provider code reports capabilities and validates its options. Local inference runs in a disposable worker. Download models only after an explicit action. Prefer CPU when requested. A test adapter stays confined to test code. Use one execution at a time with bounded retries, cancellation and a deadline. Never resubmit an ambiguous paid request automatically.
4. Use Google's documented interactive notebook experience. Keep Colab runtime selection and deletion under the owner's control. Output must match the manifest, job ID, model, language and duration. The processor first verifies source block or audio part hashes. The owner-authorized CLI trial validated the processor on a real T4. A future direct adapter still needs independent application authorization and policy clearance. Use read-only discovery before any creation and never infer balances from tier.
5. Retain the existing protected OpenAI service for eligible timed jobs while compatible. Show a per-job estimate and require consent. Require the confirmed owner ID and email for browser use. Store optional monthly estimate reservations in PostgreSQL. The API dashboard remains the authority for available credits. The replacement transcription API needs a separate alignment strategy, since plain text cannot support word-level editing. Do not guess timestamps.
6. Persist a validated result before reporting success. Display corrections separately from source evidence. Keep editing and exporting possible after provider shutdown. Source-timed exports and retimed cut exports should be unambiguous.

The local worker and file handoff can be exercised without cloud credentials. See [compute settings](COMPUTE_PROVIDERS.md), [Colab status](COLAB_SETUP.md) and [implementation evidence](IMPLEMENTATION_REPORT.md) for tested boundaries.

## Release approach

Keep the expanded UI behind a build-time flag. Old builds must still be able to open the same database. Test real local speech, manual notebook exchange and failure paths separately from stubbed requests. Exercise normal recording, chat, guest, layout, relay and recovery checks independently. A production deploy needs owner approval and the recording qualification. Disable the new UI and redeploy the last approved build for rollback. No destructive migration or credentials change is part of this plan.
