# Studio roadmap

| Step | Deliverable | Exit evidence |
| --- | --- | --- |
| 0 · Baseline | Architecture audit, isolated branch, rollback flag, security dependency patches | Repeatable build, test and dependency results |
| 1 · Media | Local library import, source validation and persistent processing state | Selected media reopens, interruption and deletion are safe |
| 2 · Interactive compute | Explicit handoff and return with signed-in owner in Colab | T4 processor and verified file return exercised through the official CLI. Verify notebook UI and multi-hour transfer before routine use |
| 3 · Timed transcript | Browser inference, deliberate optional OpenAI use, editing, synchronized review and subtitle downloads | Fresh recording through saved corrections and valid SRT and text. Keep original and cut export semantics. |
| 4 · Post-production | Extend existing clips, reframing, caption renderer and audio preview | Verify sync, intelligibility, clipping and export quality on representative media |
| 5 · Brand and repurposing | Extend brand presets and source-linked drafts | Human review of quotations and context before publishing |
| 6 · Generation | Separately approved image, video, voice and motion templates | Model licenses, identity permission, hardware, storage, costs and runtime benchmarks verified |

This iteration targets the first complete recording-to-subtitle workflow. Direct Colab automation, hosted storage of private transcripts and background GPU workers are outside that workflow. Before adding more content tools, evaluate timing and language fidelity with authorized English and mixed Filipino/English material, and test recovery under interruption. Keep the existing camera qualification independent until two full-length takes and the applicable release checks pass.

For the recorded scope and current verification status of steps 0–3, see [implementation evidence](IMPLEMENTATION_REPORT.md). Remaining work includes hosted notebook verification, evaluation with authorized bilingual material and automatic speaker segmentation. The manual notebook does not require a Studio OAuth grant.
