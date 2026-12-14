# From a Studio recording to subtitles

1. Open **Recordings** on the browser that saved the take. Expand the take and choose **Edit transcript**. Alternatively, choose **Import media**. Select a program track for the whole conversation or an individual microphone for one voice.
2. The initial selection is **Google Colab**. For a lower local load after recording, use [the private notebook](COLAB_SETUP.md). For local processing, select **This device**. Choose a language or keep **Auto**. Use **Processing options** to select tiny, base or small, CPU or WebGPU preference, and a time limit. Start **Generate transcript**. Keep the editor open during processing. A first model download can take longer than a cached run.
3. Play the original recording. The current passage follows its playback time. Click a timestamped passage to seek there, then select a word to hear it from that point and correct it. The speaker label applies to that passage. Search words or speakers. Mark unresolved sections **Needs review**. Filter by that label to work through them. Review unusual names and Scripture references against the audio.
4. Select **Save edit**. Reloading the same recording reopens the last saved text, speaker labels and flags. The uncorrected words remain available through **Restore**. Closing with changes offers an explicit save or discard.
5. Choose the export format and download. **Subtitles** produces SRT. VTT works with web players. TXT and Markdown keep the time range and speaker for each passage. JSON contains corrected words, individual source times, grouped passages and review flags. These are downloads on the original timeline. They include unsaved corrections visible in this editor. Save separately to update the library.
6. Use **Cuts & clips** for the existing non-destructive editing tools. Review-mode subtitle exports retain the original timeline. The cut editor has its own timing and export behavior. Saving a source spelling correction never trims the underlying track.

For a program with multiple camera tracks, pick the mix to transcribe everyone. Choosing a microphone or an existing audio mix can also avoid transferring video. The [provider guide](COMPUTE_PROVIDERS.md) explains costs and data sharing.

## Source, processing and artifact storage

| Item | Location and lifetime |
| --- | --- |
| Saved local take | Browser IndexedDB for metadata and track records, with existing origin-private file storage for backed tracks. Existing Studio retention rules still apply. |
| Imported audio or video | A separate local library entry. Transcription import performs no media upload. Keep an independent original outside the browser. |
| Job | One versioned attempt per session in the existing `transcript-projects` store using `['transcription-job', sessionId]`. The job contains source identity and size, attempt UUID, configuration, timing, retry count, status, last persisted milestone, optional price and artifact summary. |
| Transcript and edit | Same store under the session's string ID. Validation, project save and job completion are atomic. Revision checks reject a stale second tab. No server transcript catalog is created. |
| Notebook handoff | An original media package or audio ZIP assembled locally. A pending job retains the manifest digest. You control files downloaded to disk and any private runtime. |
| Models | Browser cache, explicitly configured offline QA cache or dedicated notebook runtime. Project deletion leaves shared model caches intact. |
| Downloaded exports | User-selected download destination, independent of the project. Keep exports and source backups before changing browsers, clearing storage or deploying on a different origin. |

Deleting a local take through **Recordings → Delete** removes its browser job, project and library track entries in one transaction. Existing recording recovery and review-link safeguards still apply. The action cannot remove independent downloads, provider records or notebook runtimes.

## Execution and recovery

`preparing → processing → completed` is the local path. A notebook stops at `awaiting-import` until a validated return is imported. A failed, interrupted or cancelled attempt may be retried with a fresh ID. Original source IDs and sizes must still match. Only the browser holding the Web Lock can run the processor, including during recovery. Closing or reloading a tab may cancel the worker or leave an interrupted status for the next editor to reconcile. No media submission restarts automatically.

Progress reflects actual model downloads, audio windows or completed package parts. A phase can be indeterminate. Studio has no visibility into work in another browser or a Colab session. Local processing is limited by the selected time allowance. Manual preparation limits end at the handoff. A client abort cannot guarantee remote provider cancellation or a refund.

- **File fails to open** — use a file with a decodable audio track. Import accepts MP4, MOV, M4A, MP3, WebM, Ogg, WAV or FLAC up to 16 GiB. Browser codec support varies. Browser and Colab jobs accept up to four hours. Timed OpenAI work is limited to two hours. Input caps alone do not establish that the device, connection or remote quota can complete the job.
- **Storage full** — preserve the original, make room in this browser profile and import again. This is a local library. It is shared by users of the same origin and browser profile.
- **Model unavailable or out of memory** — check access to Hugging Face model files, try CPU with tiny or reduce the recording length. There is no automatic switch to an external service.
- **Another tab is processing** — let it finish or cancel there. Reopen the recording. A stale edit is rejected when another tab has already saved changes.
- **Permission or pricing changes** — sign in with the authorized account and refresh the estimate. Network failures, cancellation and timeout can occur after an API upload. Check usage before approving a new attempt.
- **Import failed** — keep the same waiting recording and choose the original downloaded JSON. A digest or job mismatch cannot replace the transcript. Recreate the package only after cancelling the pending import.

## Fidelity

Playback and captions use source seconds. Browser Whisper uses overlapping 30-second windows. Timestamps are model estimates. Close repetitions stay in the verbatim draft and are flagged for review. The notebook can report per-word probabilities. Low confidence, zero-length tokens and explicit unclear markers receive review flags. A provider that does not supply confidence cannot support a reliable confidence score. Lack of a flag is never verification of a quotation. Translation is explicitly labelled. A human editor decides the final words.
