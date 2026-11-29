let ready: Promise<boolean> | undefined;

/** A cold hardware encoder can accept the first few frames without returning
 * any before a live track exhausts its buffers. Exercise and flush the codec
 * with a private synthetic frame before opening the capture sources. */
export function warmRecordingH264Encoder(): Promise<boolean> {
  if (ready) return ready;
  ready = new Promise<boolean>(resolve => {
    let encoder: VideoEncoder | undefined;
    let producedFrame = false;
    let settled = false;
    const finish = (success: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (encoder && encoder.state !== 'closed') encoder.close();
      resolve(success);
    };
    const timeout = setTimeout(() => finish(false), 5000);
    try {
      encoder = new VideoEncoder({
        output: chunk => { producedFrame ||= chunk.byteLength > 0; },
        error: () => finish(false),
      });
      const width = 320, height = 180;
      encoder.configure({
        codec: 'avc1.42001e', width, height, bitrate: 500_000, framerate: 30,
        hardwareAcceleration: 'prefer-hardware', latencyMode: 'realtime',
      });
      const pixels = new Uint8Array(width * height * 3 / 2);
      pixels.fill(16, 0, width * height);
      pixels.fill(128, width * height);
      const frame = new VideoFrame(pixels, { format: 'I420', codedWidth: width, codedHeight: height, timestamp: 0 });
      try { encoder.encode(frame, { keyFrame: true }); }
      finally { frame.close(); }
      void encoder.flush().then(() => finish(producedFrame), () => finish(false));
    } catch { finish(false); }
  }).then(success => {
    if (!success) ready = undefined;
    return success;
  });
  return ready;
}
