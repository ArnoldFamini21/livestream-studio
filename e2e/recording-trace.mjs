/**
 * Opt-in Chromium trace of each seat's video capture and MediaRecorder pipeline
 * (SOAK_TRACE=1 with a short SOAK_SECONDS). Trace data stays in the browser
 * until Stop, so capture runs without streaming events through CDP.
 *
 * Saved per seat: camera buffers reaching the browser process, frames delivered
 * to renderer tracks, MediaRecorder intake, encoder submission, each libvpx
 * encode with its frame timestamp, encoded output, and the page's recorder
 * start/pause/stop marks. Compare with the muxed packets in the saved files.
 */
import { writeFile } from "node:fs/promises";

const CATEGORIES = ["media", "disabled-by-default-video_and_image_capture", "blink.user_timing"];
const KEEP = new Set([
  "VideoCaptureController::OnFrameReadyInBuffer",
  "VideoTrackAdapter::DeliverFrameOnVideoTaskRunner",
  "VideoTrackRecorderImpl::OnVideoFrame",
  "VideoTrackRecorderImpl::ProcessOneVideoFrame",
  "Encoder::StartFrameEncode",
  "PreEncodeFrame",
  "MediaRecorderEncoderWrapper::EncodeFrame",
  "MediaRecorderEncoderWrapper::CreateAndInitialize",
  "vpx_codec_encode",
  "MediaRecorderEncoderWrapper::OutputEncodeData",
  "ForceNewClusterOnNextFrame",
]);

export async function startSeatTrace(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Tracing.start", {
    transferMode: "ReturnAsStream",
    streamFormat: "json",
    traceConfig: { includedCategories: CATEGORIES, recordMode: "recordAsMuchAsPossible" },
  });
  return cdp;
}

export async function stopSeatTrace(cdp, file) {
  const complete = new Promise(resolve => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  const { stream, dataLossOccurred } = await complete;
  let text = "";
  for (;;) {
    const { data, eof, base64Encoded } = await cdp.send("IO.read", { handle: stream, size: 4 * 1024 * 1024 });
    text += base64Encoded ? Buffer.from(data, "base64").toString("utf8") : data;
    if (eof) break;
  }
  await cdp.send("IO.close", { handle: stream });
  const parsed = JSON.parse(text);
  const all = Array.isArray(parsed) ? parsed : parsed.traceEvents;
  const events = all
    .filter(event => KEEP.has(event.name) || event.cat === "disabled-by-default-video_and_image_capture"
      || (event.cat === "blink.user_timing" && /^soak:/.test(event.name)))
    .map(({ name, cat, ph, ts, dur, pid, tid, args }) => ({ name, ...(cat === "disabled-by-default-video_and_image_capture" ? { cat: "capture" } : {}), ph, ts, ...(dur === undefined ? {} : { dur }), pid, tid, ...(args && Object.keys(args).length ? { args } : {}) }));
  const threadNames = all.filter(event => event.ph === "M" && event.name === "thread_name")
    .map(({ pid, tid, args }) => ({ pid, tid, name: args?.name }));
  const processNames = all.filter(event => event.ph === "M" && event.name === "process_name")
    .map(({ pid, args }) => ({ pid, name: args?.name }));
  await writeFile(file, JSON.stringify({ dataLossOccurred: Boolean(dataLossOccurred), processNames, threadNames, events }));
  return { events: events.length, dataLossOccurred: Boolean(dataLossOccurred) };
}
