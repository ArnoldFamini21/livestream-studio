import { useEffect, useRef, useCallback, useMemo } from 'react';
import { registerRecordingPaintTrack } from '../utils/recordingPaintedVideoSource.ts';
import { useFlushableOpusRecording } from '../utils/primaryRecordingRecorder.ts';
import { drawParticipantCards } from '../utils/compositorParticipantCards.ts';
import { CHAT_REACTION_EMOJIS, type ActiveMedia, type BroadcastOrientation, type LivePoll, type LogoPlacement, type LogoPosition, type LogoSize, type QAQuestion, type StageBackground } from '@studio/shared';
import type { BannerData } from '../components/BannerOverlay.tsx';
import { getCommentAvatarInitial, getCommentSourceLabel, type HighlightedComment } from '../components/CommentHighlight.tsx';
import type { LowerThirdData } from '../components/LowerThird.tsx';
import { REACTION_OVERLAY_DURATION_MS, type FloatingReaction } from '../components/ReactionOverlay.tsx';
import type { TimerData } from '../components/TimerOverlay.tsx';
import type { TickerData } from '../components/TickerOverlay.tsx';
import type { WidgetOverlayData } from '../components/WidgetOverlay.tsx';
import { buildLowerThirdCanvasFont, normalizeLowerThirdAccentColor } from '../utils/lowerThirds.ts';
import { getCompositorCoordinateScales } from '../utils/compositorCoordinates.ts';
import {
  canDrawMediaImage,
  canDrawMediaVideo,
  getCompositorVideoDrawPlan,
  getCompositorVideoObjectFit,
  isCompositorFeedbackSource,
} from '../utils/compositorVideo.ts';
import { DEFAULT_LOGO_OPACITY, normalizeLogoOpacity } from '../utils/logoWatermark.ts';
import { getLogoCanvasRect } from '../utils/logoPosition.ts';
import { applyCompositorClipShapes, getCompositorClipShapes, type CompositorClipShape } from '../utils/compositorClip.ts';
import type { ActiveStreamScreen } from '../utils/streamScreens.ts';
import type { LiveCaptionSegment } from './useLiveCaptions.ts';
import { createFrameTicker } from '../utils/frameTicker.ts';
import { OverlayPresenceTracker } from '../utils/canvasMotion.ts';
import {
  applyCanvasMotion,
  drawBannerOverlay,
  drawSceneTransitionOverlay,
  drawTickerOverlay,
  getLowerThirdCanvasMotion,
  LOWER_THIRD_CANVAS_EXIT_MS,
  STILL_MOTION,
  type CanvasMotion,
  type CompositorSceneTransition,
  OVERLAY_FONT_FAMILY,
  type OverlayScale,
} from '../utils/compositorOverlays.ts';
import type { ChatOverlayComment } from '../utils/chatOverlayComments.ts';
import {
  createChatOverlayLayoutCache,
  getChatOverlayInsetCss,
  type ChatOverlayLayoutSettings,
} from '../utils/chatOverlayLayout.ts';
import { drawChatOverlay, getChatOverlayFontRevision, getSharedChatOverlayMeasure } from '../utils/chatOverlayCanvas.ts';
import {
  CompositorLayoutCache,
  hasLayoutAnimation,
  observeCompositorLayout,
} from '../utils/compositorLayoutCache.ts';
import { loadCanvasFonts } from '../utils/canvasFonts.ts';
import { COMPOSITOR_FPS } from '../utils/compositorDemand.ts';
import { getContextCanvasSize, getProgramCanvasSize } from '../utils/compositorCanvasSize.ts';
import { drawStageBackground } from '../utils/compositorBackground.ts';
import { DEFAULT_CANVAS_FONT_FAMILY } from '../utils/brandFonts.ts';
import { fitQuestionAuthorLabel } from '../utils/viewerQuestionLabel.ts';
import { createOverlayQrCanvas, fitOverlayQr } from '../utils/overlayQr.ts';
import { drawWidgetCaptureFrame, WIDGET_CAPTURE_ATTRIBUTE, type WidgetCaptureSources } from '../utils/widgetTabCapture.ts';

const PROGRAM_FRAME_WAIT_MS = 3_000;
const PROGRAM_FRAME_MAX_INTERVAL_MS = 500;

interface ProgramTrackProcessor {
  new (options: { track: MediaStreamTrack; maxBufferSize: number }): {
    readable: ReadableStream<VideoFrame>;
  };
}

/** Confirm that the program stream is delivering frames, using a temporary sink. */
async function waitForProgramCapture(track: MediaStreamTrack, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted || track.readyState !== 'live') return false;

  // A separate track lets us cancel the probe without affecting the recorder,
  // relay, or return. No pixels are copied or retained by the probe.
  const probe = track.clone();
  try {
    return await new Promise<boolean>((resolve) => {
      let previousFrameAt = Number.NEGATIVE_INFINITY;
      let finished = false;
      let dispose = () => {};
      const finish = (ready: boolean) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        dispose();
        resolve(ready);
      };
      const onAbort = () => finish(false);
      const timeout = window.setTimeout(onAbort, PROGRAM_FRAME_WAIT_MS);
      signal.addEventListener('abort', onAbort, { once: true });

      const observeFrame = (at: number) => {
        if (at > previousFrameAt && at - previousFrameAt <= PROGRAM_FRAME_MAX_INTERVAL_MS) {
          finish(track.readyState === 'live');
        }
        previousFrameAt = at;
      };

      const Processor = (globalThis as typeof globalThis & { MediaStreamTrackProcessor?: ProgramTrackProcessor }).MediaStreamTrackProcessor;
      if (Processor) {
        try {
          const reader = new Processor({ track: probe, maxBufferSize: 1 }).readable.getReader();
          dispose = () => { void reader.cancel().catch(() => {}); };
          void (async () => {
            while (!finished) {
              const { done, value: frame } = await reader.read();
              if (done) { finish(false); break; }
              const capturedAt = frame.timestamp / 1_000;
              frame.close();
              if (!finished) observeFrame(capturedAt);
            }
          })().catch(onAbort);
          return;
        } catch { /* Fall through to browser playback on unsupported tracks. */ }
      }

      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = new MediaStream([probe]);
      let stopObserving: (() => void) | undefined;
      dispose = () => {
        stopObserving?.();
        video.pause();
        video.srcObject = null;
      };
      if (typeof video.getVideoPlaybackQuality === 'function') {
        let frameCount = 0;
        const poll = window.setInterval(() => {
          const frames = video.getVideoPlaybackQuality().totalVideoFrames;
          if (frames === frameCount) return;
          frameCount = frames;
          observeFrame(performance.now());
        }, 50);
        stopObserving = () => window.clearInterval(poll);
      } else if (typeof video.requestVideoFrameCallback === 'function') {
        const draw: VideoFrameRequestCallback = (_now, { mediaTime }) => {
          observeFrame(mediaTime * 1_000);
          if (!finished) callback = video.requestVideoFrameCallback(draw);
        };
        let callback = video.requestVideoFrameCallback(draw);
        stopObserving = () => video.cancelVideoFrameCallback?.(callback);
      } else {
        finish(false);
        return;
      }
      void video.play().catch(onAbort);
    });
  } finally {
    probe.stop();
  }
}

export interface CompositorProps {
  /** Keep a stable track available to the relay, including while drawing is idle. */
  outputStreamRef?: React.MutableRefObject<MediaStream | null>;
  drawRate?: number;
  containerRef: React.RefObject<HTMLDivElement>;
  /** The second program shares active media and playback with the primary stage. */
  mediaSourceRef?: React.RefObject<HTMLDivElement>;
  outputSize?: { width: number; height: number };
  isActive: boolean;
  banners: BannerData[];
  lowerThirds: LowerThirdData[];
  timers: TimerData[];
  tickers: TickerData[];
  widgets?: WidgetOverlayData[];
  activeMedia?: ActiveMedia | null;
  activeMediaSlideIndex?: number;
  highlightedComment?: HighlightedComment | null;
  highlightedQA?: QAQuestion | null;
  highlightedPoll?: LivePoll | null;
  floatingReactions?: FloatingReaction[];
  caption?: LiveCaptionSegment | null;
  stageBackground?: StageBackground;
  brandColor?: string;
  logoUrl?: string | null;
  logoPlacement?: LogoPlacement;
  logoPosition?: LogoPosition | null;
  logoSize?: LogoSize;
  logoOpacity?: number;
  streamScreen?: ActiveStreamScreen | null;
  /** The scene transition the stage is showing, drawn into the program too. */
  sceneTransition?: CompositorSceneTransition | null;
  /** 16:9 draws 1920x1080, 9:16 draws 1080x1920; the stage must be laid out to match. */
  orientation?: BroadcastOrientation;
  /** CSS font stack for banners, tickers, lower thirds and widget text (already loaded). */
  brandFontFamily?: string | null;
  /** The on-screen chat: comments already filtered for privacy, plus its layout settings. Not drawn when null. */
  chatOverlay?: { comments: ChatOverlayComment[]; settings: ChatOverlayLayoutSettings } | null;
  /** Tab-captured widget frames by widget id; widgets without one draw a placeholder. */
  widgetCaptureSources?: React.MutableRefObject<WidgetCaptureSources>;
}

/** A stage video's place on the canvas, cached until the layout changes. */
interface CompositorVideoPlan {
  video: HTMLVideoElement;
  x: number;
  y: number;
  width: number;
  height: number;
  fade: number;
  clipShapes: CompositorClipShape[];
  objectFit: ReturnType<typeof getCompositorVideoObjectFit>;
}

interface CompositorStagePlan {
  stageOpacity: number;
  videos: CompositorVideoPlan[];
}

/** The stage's scene-transition overlay; its stinger clip is drawn with the overlay, not as a tile. */
const SCENE_TRANSITION_SELECTOR = '[data-compositor-scene-transition]';

const AVATAR_COLORS = [
  '#6366f1', '#8b5cf6', '#a855f7', '#d946ef',
  '#ec4899', '#f43f5e', '#ef4444', '#f97316',
  '#eab308', '#22c55e', '#14b8a6', '#06b6d4',
  '#3b82f6', '#2563eb',
];

function truncateCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = '...';
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${text.slice(0, mid)}${ellipsis}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${text.slice(0, low)}${ellipsis}`;
}

function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return [];

  const lines: string[] = [];
  let line = '';

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const candidate = line ? `${line} ${word}` : word;

    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
      continue;
    }

    if (line) {
      lines.push(line);
      line = word;
    } else {
      lines.push(truncateCanvasText(ctx, word, maxWidth));
      line = '';
    }

    if (lines.length === maxLines) {
      const last = lines[maxLines - 1];
      lines[maxLines - 1] = truncateCanvasText(ctx, `${last} ...`, maxWidth);
      return lines;
    }
  }

  if (line && lines.length < maxLines) {
    lines.push(truncateCanvasText(ctx, line, maxWidth));
  }

  return lines;
}

function getAvatarColor(name: string): string {
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = name.charCodeAt(index) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function getWidgetHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'Widget';
  }
}

export function getWidgetCanvasRect(
  widget: Pick<WidgetOverlayData, 'widthPercent' | 'heightPercent' | 'position'>,
  canvas: { width: number; height: number } = { width: 1920, height: 1080 }
): { x: number; y: number; width: number; height: number } {
  const W = canvas.width;
  const H = canvas.height;
  const width = Math.round(W * Math.min(0.95, Math.max(0.2, widget.widthPercent / 100)));
  const height = Math.round(H * Math.min(0.85, Math.max(0.12, widget.heightPercent / 100)));
  const marginX = 48;
  const marginY = 48;

  switch (widget.position) {
    case 'top-left':
      return { x: marginX, y: marginY, width, height };
    case 'top-right':
      return { x: W - marginX - width, y: marginY, width, height };
    case 'bottom-left':
      return { x: marginX, y: H - marginY - height - 52, width, height };
    case 'bottom-right':
      return { x: W - marginX - width, y: H - marginY - height - 52, width, height };
    case 'center':
    default:
      return { x: (W - width) / 2, y: (H - height) / 2, width, height };
  }
}

function drawBroadcastWidgetOverlay(
  ctx: CanvasRenderingContext2D,
  widget: WidgetOverlayData,
  brandColor: string,
  fontFamily: string = DEFAULT_CANVAS_FONT_FAMILY,
  capture: HTMLVideoElement | null = null,
  stageRect: { x: number; y: number; width: number; height: number } | null = null
) {
  const rect = stageRect || getWidgetCanvasRect(widget, getContextCanvasSize(ctx));
  ctx.save();
  ctx.globalAlpha = Math.min(1, Math.max(0.2, widget.opacity));
  // A tab-captured widget goes out as it looks in the studio.
  if (capture && drawWidgetCaptureFrame(ctx, capture, rect, 20)) {
    ctx.restore();
    return;
  }
  ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(rect.x, rect.y, rect.width, rect.height, 22);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = brandColor;
  ctx.fillRect(rect.x, rect.y, rect.width, 8);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
  ctx.font = `700 30px ${fontFamily}`;
  ctx.fillText(truncateCanvasText(ctx, widget.name || 'Widget', rect.width - 64), rect.x + 32, rect.y + 58);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
  ctx.font = `600 20px ${fontFamily}`;
  ctx.fillText(truncateCanvasText(ctx, getWidgetHost(widget.url), rect.width - 64), rect.x + 32, rect.y + 92);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  ctx.setLineDash([14, 14]);
  ctx.strokeRect(rect.x + 32, rect.y + 122, rect.width - 64, Math.max(48, rect.height - 154));
  ctx.restore();
}

/** Computed opacity (CSS transitions and animations included); 1 without an element. */
function getElementOpacity(element: Element | null): number {
  if (!element) return 1;
  const value = Number.parseFloat(getComputedStyle(element).opacity);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fill();
}

function getScaledNodeRect(
  node: Element | null,
  containerBounds: DOMRect,
  scaleX: number,
  scaleY: number
) {
  if (!node) {
    return { x: 8, y: 8, width: 1904, height: 1064 };
  }

  const rect = node.getBoundingClientRect();
  return {
    x: (rect.left - containerBounds.left) * scaleX,
    y: (rect.top - containerBounds.top) * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  };
}

function drawContainedSource(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  x: number,
  y: number,
  width: number,
  height: number
) {
  if (sourceWidth <= 0 || sourceHeight <= 0 || width <= 0 || height <= 0) return;
  const scale = Math.min(width / sourceWidth, height / sourceHeight);
  const drawnWidth = sourceWidth * scale;
  const drawnHeight = sourceHeight * scale;
  const dx = x + (width - drawnWidth) / 2;
  const dy = y + (height - drawnHeight) / 2;
  ctx.drawImage(source, dx, dy, drawnWidth, drawnHeight);
}

function drawMediaFallbackCard(
  ctx: CanvasRenderingContext2D,
  media: ActiveMedia,
  x: number,
  y: number,
  width: number,
  height: number,
  brandColor: string,
  label = 'Shared media'
) {
  const cardWidth = Math.min(760, width * 0.72);
  const cardHeight = Math.min(380, height * 0.62);
  const cardX = x + (width - cardWidth) / 2;
  const cardY = y + (height - cardHeight) / 2;

  ctx.save();
  const gradient = ctx.createLinearGradient(cardX, cardY, cardX + cardWidth, cardY + cardHeight);
  gradient.addColorStop(0, 'rgba(17, 24, 39, 0.96)');
  gradient.addColorStop(1, 'rgba(49, 46, 129, 0.9)');
  ctx.fillStyle = gradient;
  drawRoundedRect(ctx, cardX, cardY, cardWidth, cardHeight, 24);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(cardX, cardY, cardWidth, cardHeight, 24);
  ctx.stroke();

  const iconSize = 96;
  const iconX = cardX + (cardWidth - iconSize) / 2;
  const iconY = cardY + 62;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
  drawRoundedRect(ctx, iconX, iconY, iconSize, iconSize, 22);
  ctx.strokeStyle = brandColor;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.rect(iconX + 24, iconY + 26, iconSize - 48, iconSize - 42);
  ctx.moveTo(iconX + 36, iconY + iconSize - 22);
  ctx.lineTo(iconX + iconSize - 36, iconY + iconSize - 22);
  ctx.moveTo(iconX + iconSize / 2, iconY + iconSize - 42);
  ctx.lineTo(iconX + iconSize / 2, iconY + iconSize - 22);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = 'white';
  ctx.font = '800 36px Inter, Arial, sans-serif';
  const titleLines = wrapCanvasText(ctx, media.name, cardWidth - 96, 2);
  titleLines.forEach((line, index) => {
    ctx.fillText(line, cardX + cardWidth / 2, iconY + iconSize + 58 + index * 42);
  });

  ctx.fillStyle = 'rgba(255, 255, 255, 0.62)';
  ctx.font = '800 20px Inter, Arial, sans-serif';
  ctx.fillText(label.toUpperCase(), cardX + cardWidth / 2, cardY + cardHeight - 54);
  ctx.restore();
}

function clampMediaSlideIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(total - 1, Math.max(0, index));
}

function getDeckSourceLabel(media: ActiveMedia): string {
  return media.preview?.sourceFormat === 'pdf' ? 'PDF' : 'PowerPoint';
}

function getPresentationSlideImageUrl(media: ActiveMedia | null | undefined, slideIndex: number): string | null {
  const slides = media?.preview?.kind === 'presentation-slides' ? media.preview.slides : [];
  if (slides.length === 0) return null;
  const currentIndex = clampMediaSlideIndex(slideIndex, slides.length);
  return slides[currentIndex]?.imageUrl || null;
}

function drawPresentationMediaPreview(
  ctx: CanvasRenderingContext2D,
  media: ActiveMedia,
  slideImage: HTMLImageElement | null,
  slideIndex: number,
  x: number,
  y: number,
  width: number,
  height: number,
  brandColor: string
): boolean {
  const slides = media.preview?.kind === 'presentation-slides' ? media.preview.slides : [];
  if (slides.length === 0) return false;

  const currentIndex = clampMediaSlideIndex(slideIndex, slides.length);
  const sourceLabel = getDeckSourceLabel(media);
  const slide = slides[currentIndex];
  if (slide.imageUrl && slideImage?.complete && slideImage.naturalWidth > 0) {
    drawContainedSource(ctx, slideImage, slideImage.naturalWidth, slideImage.naturalHeight, x, y, width, height);
    return true;
  }

  drawMediaFallbackCard(
    ctx,
    media,
    x,
    y,
    width,
    height,
    brandColor,
    slide.imageUrl ? `${sourceLabel} slide loading` : `${sourceLabel} render unavailable`
  );
  return true;
}

function drawActiveMediaOverlay(
  ctx: CanvasRenderingContext2D,
  media: ActiveMedia,
  mediaNode: Element | null,
  containerBounds: DOMRect,
  scaleX: number,
  scaleY: number,
  presentationSlideImage: HTMLImageElement | null,
  brandColor: string,
  slideIndex: number,
  clipShapes: CompositorClipShape[] = [],
  playbackNode: Element | null = mediaNode,
) {
  const rect = getScaledNodeRect(mediaNode, containerBounds, scaleX, scaleY);
  ctx.save();
  // The content frame matches the content's shape, so it needs no letterbox fill;
  // rounded corners follow the stage exactly.
  applyCompositorClipShapes(ctx, clipShapes);

  const image = playbackNode?.querySelector('img');
  if (media.type === 'image' && image instanceof HTMLImageElement && canDrawMediaImage(image, window.location.href)) {
    drawContainedSource(ctx, image, image.naturalWidth, image.naturalHeight, rect.x, rect.y, rect.width, rect.height);
    ctx.restore();
    return;
  }

  if (media.type === 'video') {
    const video = playbackNode?.querySelector('video');
    if (video instanceof HTMLVideoElement && canDrawMediaVideo(video, window.location.href)) {
      try {
        drawContainedSource(ctx, video, video.videoWidth, video.videoHeight, rect.x, rect.y, rect.width, rect.height);
        ctx.restore();
        return;
      } catch {
        // Fall through to a safe card instead of risking a broken compositor.
      }
    }
  }

  if (media.preview?.kind === 'presentation-slides' && drawPresentationMediaPreview(ctx, media, presentationSlideImage, slideIndex, rect.x, rect.y, rect.width, rect.height, brandColor)) {
    ctx.restore();
    return;
  }

  const label = media.type === 'presentation'
    ? 'Presentation deck'
    : media.type === 'pdf'
      ? 'PDF shared'
      : media.type === 'video'
        ? 'Video media'
        : media.type === 'image'
          ? 'Image media'
          : 'Shared file';
  drawMediaFallbackCard(ctx, media, rect.x, rect.y, rect.width, rect.height, brandColor, label);
  ctx.restore();
}

function drawVideoElementFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  x: number,
  y: number,
  width: number,
  height: number,
  cachedObjectFit?: ReturnType<typeof getCompositorVideoObjectFit>
): boolean {
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0 || width <= 0 || height <= 0) {
    return false;
  }

  const objectFit = cachedObjectFit ?? getCompositorVideoObjectFit(video);
  const plan = getCompositorVideoDrawPlan(video.videoWidth, video.videoHeight, width, height, objectFit);
  if (!plan) return false;

  // Your own camera is mirrored in the studio (a self-view convention), but
  // the broadcast shows every camera as it is, so text and gestures read correctly.
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();

  if (objectFit === 'contain') {
    ctx.fillStyle = '#000';
    ctx.fillRect(x, y, width, height);
  }

  ctx.drawImage(
    video,
    plan.sourceX,
    plan.sourceY,
    plan.sourceWidth,
    plan.sourceHeight,
    x + plan.destX,
    y + plan.destY,
    plan.destWidth,
    plan.destHeight
  );

  ctx.restore();
  return true;
}

function formatTimerTime(totalSeconds: number): string {
  const m = Math.floor(Math.abs(totalSeconds) / 60);
  const s = Math.abs(totalSeconds) % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function drawBroadcastTimer(
  ctx: CanvasRenderingContext2D,
  timer: TimerData,
  brandColor: string,
  options: { hasBanner: boolean; hasTicker: boolean; hasLowerThird: boolean }
) {
  if (!timer.visible) return;

  const isFinished = timer.mode === 'countdown' && timer.remainingSeconds <= 0 && !timer.isRunning;
  const isUrgent = timer.mode === 'countdown' && timer.remainingSeconds <= 10 && timer.remainingSeconds > 0;
  const urgentColor = isFinished ? '#ef4444' : isUrgent ? '#f97316' : null;
  const text = formatTimerTime(timer.remainingSeconds);

  const timeFont = timer.style === 'bold'
    ? '800 60px ui-monospace, SFMono-Regular, Menlo, Monaco, monospace'
    : timer.style === 'neon'
      ? '700 54px ui-monospace, SFMono-Regular, Menlo, Monaco, monospace'
      : '700 48px ui-monospace, SFMono-Regular, Menlo, Monaco, monospace';
  const paddingX = timer.style === 'bold' ? 34 : 28;
  const paddingY = timer.style === 'bold' ? 22 : 18;
  const labelHeight = isFinished ? 24 : 0;

  ctx.save();
  ctx.font = timeFont;
  const width = Math.max(174, Math.ceil(ctx.measureText(text).width + paddingX * 2));
  const height = paddingY * 2 + (timer.style === 'bold' ? 60 : 54) + labelHeight;
  const margin = 44;
  const bottomReserve = Math.max(
    0,
    options.hasTicker ? 74 : 0,
    options.hasBanner ? 184 : 0,
    options.hasLowerThird && timer.position === 'bottom-left' ? 126 : 0
  );
  const canvas = getContextCanvasSize(ctx);
  const x = timer.position.endsWith('right') ? canvas.width - margin - width : margin;
  const y = timer.position.startsWith('bottom') ? canvas.height - margin - bottomReserve - height : margin;

  if (timer.style === 'bold') {
    ctx.shadowColor = urgentColor ? `${urgentColor}66` : 'rgba(99, 102, 241, 0.4)';
    ctx.shadowBlur = 26;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = urgentColor || brandColor;
    drawRoundedRect(ctx, x, y, width, height, 18);
  } else if (timer.style === 'neon') {
    ctx.shadowColor = urgentColor || '#22d3ee';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 0;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
    drawRoundedRect(ctx, x, y, width, height, 16);
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = urgentColor || '#22d3ee';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, 16);
    ctx.stroke();
  } else {
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.64)';
    drawRoundedRect(ctx, x, y, width, height, 14);
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = urgentColor || 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, 14);
    ctx.stroke();
  }

  ctx.shadowColor = timer.style === 'neon' ? (urgentColor || '#22d3ee') : 'transparent';
  ctx.shadowBlur = timer.style === 'neon' ? 14 : 0;
  ctx.fillStyle = timer.style === 'bold' ? 'white' : urgentColor || (timer.style === 'neon' ? '#22d3ee' : 'white');
  ctx.font = timeFont;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + width / 2, y + paddingY + (timer.style === 'bold' ? 30 : 27));

  if (isFinished) {
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = timer.style === 'bold' ? 'rgba(255, 255, 255, 0.82)' : urgentColor || 'rgba(255, 255, 255, 0.68)';
    ctx.font = '800 16px Inter, Arial, sans-serif';
    ctx.fillText('TIME', x + width / 2, y + height - 18);
  }

  ctx.restore();
}

function drawLowerThird(
  ctx: CanvasRenderingContext2D,
  lowerThird: LowerThirdData,
  brandColor: string,
  options: { hasBanner: boolean; hasTicker: boolean },
  motion: CanvasMotion = STILL_MOTION,
  brandFontFamily: string | null = null
) {
  const canvas = getContextCanvasSize(ctx);
  const paddingX = 34;
  const nameHeight = lowerThird.style === 'minimal' ? 58 : 64;
  const titleHeight = lowerThird.title ? 42 : 0;
  const height = nameHeight + titleHeight;
  const bottom = options.hasBanner ? 208 : options.hasTicker ? 104 : 74;
  const x = Math.min(80, Math.round(canvas.width * 0.06));
  const y = canvas.height - bottom - height;
  const maxWidth = Math.min(720, canvas.width - x * 2);
  const minWidth = Math.min(360, maxWidth);
  const normalizedAccentColor = normalizeLowerThirdAccentColor(lowerThird.accentColor);
  const accentColor = normalizedAccentColor || brandColor;

  ctx.save();
  ctx.font = lowerThird.style === 'bold'
    ? buildLowerThirdCanvasFont(700, 34, lowerThird.fontFamily, brandFontFamily)
    : buildLowerThirdCanvasFont(700, 32, lowerThird.fontFamily, brandFontFamily);
  const nameWidth = ctx.measureText(lowerThird.name).width;
  ctx.font = buildLowerThirdCanvasFont(500, 24, lowerThird.fontFamily, brandFontFamily);
  const titleWidth = lowerThird.title ? ctx.measureText(lowerThird.title).width : 0;
  const width = Math.min(maxWidth, Math.max(minWidth, Math.ceil(Math.max(nameWidth, titleWidth) + paddingX * 2)));
  // Enter/exit motion chosen for this lower third, as in the preview.
  applyCanvasMotion(ctx, motion, { x, y, width, height });

  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;

  if (lowerThird.style === 'gradient') {
    const gradient = ctx.createLinearGradient(x, y, x + width, y + height);
    gradient.addColorStop(0, accentColor);
    gradient.addColorStop(1, '#ec4899');
    ctx.fillStyle = gradient;
    drawRoundedRect(ctx, x, y, width, height, 18);
  } else if (lowerThird.style === 'glass') {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    drawRoundedRect(ctx, x, y, width, height, 18);
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = normalizedAccentColor || 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, 18);
    ctx.stroke();
  } else if (lowerThird.style === 'bold') {
    ctx.fillStyle = accentColor;
    drawRoundedRect(ctx, x, y, width, nameHeight, 14);
    if (titleHeight > 0) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
      drawRoundedRect(ctx, x, y + nameHeight - 4, width, titleHeight + 4, 12);
    }
  } else {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
    drawRoundedRect(ctx, x, y, width, height, 14);
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = accentColor;
    ctx.fillRect(x, y, 8, height);
  }

  ctx.shadowColor = 'transparent';
  ctx.fillStyle = 'white';
  ctx.font = lowerThird.style === 'bold'
    ? buildLowerThirdCanvasFont(700, 34, lowerThird.fontFamily, brandFontFamily)
    : buildLowerThirdCanvasFont(700, 32, lowerThird.fontFamily, brandFontFamily);
  ctx.textBaseline = 'middle';
  ctx.fillText(truncateCanvasText(ctx, lowerThird.name, width - paddingX * 2), x + paddingX, y + nameHeight / 2);

  if (lowerThird.title) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.84)';
    ctx.font = buildLowerThirdCanvasFont(500, 24, lowerThird.fontFamily, brandFontFamily);
    ctx.fillText(
      truncateCanvasText(ctx, lowerThird.title, width - paddingX * 2),
      x + paddingX,
      y + nameHeight + titleHeight / 2 - 2
    );
  }
  ctx.restore();
}

function drawLiveCaption(
  ctx: CanvasRenderingContext2D,
  caption: LiveCaptionSegment,
  brandColor: string,
  options: { hasBanner: boolean; hasTicker: boolean; hasLowerThird: boolean; hasCenterOverlay: boolean }
) {
  const text = caption.text.trim();
  if (!text) return;

  const canvas = getContextCanvasSize(ctx);
  const maxWidth = Math.min(1260, canvas.width - 80);
  const minWidth = Math.min(560, maxWidth);
  const paddingX = 34;
  const paddingY = 24;
  const speakerHeight = caption.speakerName ? 28 : 0;
  const lineHeight = 42;
  const lineGap = 4;
  const reservedBottom = Math.max(
    52,
    options.hasTicker ? 112 : 0,
    options.hasLowerThird ? 164 : 0,
    options.hasBanner ? 224 : 0,
    options.hasCenterOverlay ? 188 : 0
  );

  ctx.save();
  ctx.font = '700 34px Inter, Arial, sans-serif';
  const lines = wrapCanvasText(ctx, text, maxWidth - paddingX * 2, 2);
  if (lines.length === 0) {
    ctx.restore();
    return;
  }
  const widestLine = lines.reduce((width, line) => Math.max(width, ctx.measureText(line).width), 0);
  ctx.font = '800 22px Inter, Arial, sans-serif';
  const speakerWidth = caption.speakerName ? ctx.measureText(caption.speakerName).width + 88 : 0;
  const width = Math.min(maxWidth, Math.max(minWidth, Math.ceil(Math.max(widestLine, speakerWidth) + paddingX * 2)));
  const height = paddingY * 2 + speakerHeight + lines.length * lineHeight + Math.max(0, lines.length - 1) * lineGap;
  const x = (canvas.width - width) / 2;
  const y = canvas.height - reservedBottom - height;

  ctx.shadowColor = 'rgba(0, 0, 0, 0.34)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = 'rgba(2, 6, 23, 0.82)';
  drawRoundedRect(ctx, x, y, width, height, 18);

  ctx.shadowColor = 'transparent';
  ctx.fillStyle = brandColor;
  ctx.fillRect(x, y, width, 6);

  let cursorY = y + paddingY;
  if (caption.speakerName) {
    ctx.fillStyle = brandColor;
    drawRoundedRect(ctx, x + paddingX, cursorY - 2, 54, 26, 6);
    ctx.fillStyle = 'white';
    ctx.font = '900 20px Inter, Arial, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('CC', x + paddingX + 14, cursorY + 11);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.font = '800 22px Inter, Arial, sans-serif';
    ctx.fillText(truncateCanvasText(ctx, caption.speakerName, width - paddingX * 2 - 72), x + paddingX + 72, cursorY + 11);
    cursorY += speakerHeight;
  }

  ctx.fillStyle = caption.interim ? 'rgba(255, 255, 255, 0.82)' : 'white';
  ctx.font = '700 34px Inter, Arial, sans-serif';
  ctx.textBaseline = 'top';
  lines.forEach((line, index) => {
    ctx.fillText(line, x + paddingX, cursorY + index * (lineHeight + lineGap));
  });

  ctx.restore();
}

function drawBroadcastComment(ctx: CanvasRenderingContext2D, comment: HighlightedComment, bottom: number) {
  const isFlash = comment.displayMode === 'flash';
  const canvas = getContextCanvasSize(ctx);
  const width = Math.min(760, canvas.width - 80);
  const padding = 26;
  const avatarSize = 56;
  const x = (canvas.width - width) / 2;
  const textX = x + padding + avatarSize + 20;
  const maxTextWidth = width - padding * 2 - avatarSize - 20;
  const sourceLabel = getCommentSourceLabel(comment.sourcePlatform);
  const label = sourceLabel
    ? `${isFlash ? 'AUDIENCE FLASH' : 'FEATURED'} / ${sourceLabel.toUpperCase()}`
    : isFlash ? 'AUDIENCE FLASH' : 'FEATURED COMMENT';

  ctx.save();
  ctx.font = '500 28px Inter, Arial, sans-serif';
  const contentLines = wrapCanvasText(ctx, comment.content, maxTextWidth, 2);
  const height = Math.max(126, padding * 2 + 42 + contentLines.length * 34);
  const y = canvas.height - bottom - height;

  ctx.shadowColor = 'rgba(0, 0, 0, 0.36)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = isFlash ? 'rgba(31, 23, 25, 0.86)' : 'rgba(15, 15, 20, 0.82)';
  drawRoundedRect(ctx, x, y, width, height, 22);
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = isFlash ? 'rgba(251, 191, 36, 0.28)' : 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 22);
  ctx.stroke();

  const accent = ctx.createLinearGradient(x, y, x + width, y);
  if (isFlash) {
    accent.addColorStop(0, '#facc15');
    accent.addColorStop(0.52, '#fb7185');
    accent.addColorStop(1, '#a78bfa');
  } else {
    accent.addColorStop(0, '#22d3ee');
    accent.addColorStop(0.48, '#a78bfa');
    accent.addColorStop(1, '#f472b6');
  }
  ctx.fillStyle = accent;
  drawRoundedRect(ctx, x, y, width, 8, 4);

  ctx.fillStyle = isFlash ? '#fef3c7' : '#cffafe';
  ctx.font = '800 18px Inter, Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(label, x + padding, y + padding - 4);

  ctx.fillStyle = comment.avatarColor || getAvatarColor(comment.senderName);
  ctx.beginPath();
  ctx.arc(x + padding + avatarSize / 2, y + padding + 26 + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = 'white';
  ctx.font = '800 24px Inter, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(getCommentAvatarInitial(comment.senderName), x + padding + avatarSize / 2, y + padding + 26 + avatarSize / 2 + 1);

  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.font = '800 25px Inter, Arial, sans-serif';
  ctx.fillText(truncateCanvasText(ctx, comment.senderName, maxTextWidth), textX, y + padding + 50);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
  ctx.font = '500 28px Inter, Arial, sans-serif';
  contentLines.forEach((line, index) => {
    ctx.fillText(line, textX, y + padding + 90 + index * 34);
  });
  ctx.restore();
}

function drawBroadcastQA(
  ctx: CanvasRenderingContext2D,
  question: QAQuestion,
  brandColor: string,
  bottom: number
): number {
  const canvas = getContextCanvasSize(ctx);
  const x = 56;
  const width = Math.min(720, canvas.width - x * 2);
  const padding = 28;
  const textIndent = 42;
  const textX = x + padding + textIndent;
  const maxTextWidth = width - padding * 2 - textIndent;

  ctx.save();
  ctx.font = '600 29px Inter, Arial, sans-serif';
  const questionLines = wrapCanvasText(ctx, question.content, maxTextWidth, 3);
  const answerLines = question.status === 'answered' && question.answer
    ? wrapCanvasText(ctx, question.answer, maxTextWidth, 2)
    : [];
  const height = padding * 2 + questionLines.length * 36 + 30 + (answerLines.length > 0 ? 24 + answerLines.length * 34 : 0);
  const y = canvas.height - bottom - height;

  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.72)';
  drawRoundedRect(ctx, x, y, width, height, 18);
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 18);
  ctx.stroke();

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = brandColor;
  ctx.font = '900 28px Inter, Arial, sans-serif';
  ctx.fillText('Q:', x + padding, y + padding + 28);

  ctx.fillStyle = 'white';
  ctx.font = '600 29px Inter, Arial, sans-serif';
  questionLines.forEach((line, index) => {
    ctx.fillText(line, textX, y + padding + 28 + index * 36);
  });

  const authorY = y + padding + questionLines.length * 36 + 22;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.58)';
  ctx.font = 'italic 22px Inter, Arial, sans-serif';
  const author = fitQuestionAuthorLabel(question, maxTextWidth, (text) => {
    const metrics = ctx.measureText(text);
    return Math.max(metrics.width, metrics.actualBoundingBoxRight || 0);
  });
  ctx.fillText(author, textX, authorY);

  if (answerLines.length > 0) {
    const answerTop = authorY + 30;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.beginPath();
    ctx.moveTo(x + padding, answerTop - 12);
    ctx.lineTo(x + width - padding, answerTop - 12);
    ctx.stroke();

    ctx.fillStyle = '#22c55e';
    ctx.font = '900 28px Inter, Arial, sans-serif';
    ctx.fillText('A:', x + padding, answerTop + 22);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.font = '500 27px Inter, Arial, sans-serif';
    answerLines.forEach((line, index) => {
      ctx.fillText(line, textX, answerTop + 22 + index * 34);
    });
  }

  ctx.restore();
  return height;
}

function drawBroadcastPoll(
  ctx: CanvasRenderingContext2D,
  poll: LivePoll,
  brandColor: string,
  bottom: number
): number {
  const canvas = getContextCanvasSize(ctx);
  const x = 56;
  const width = Math.min(680, canvas.width - x * 2);
  const padding = 26;
  const maxTextWidth = width - padding * 2;

  ctx.save();
  ctx.font = '800 30px Inter, Arial, sans-serif';
  const questionLines = wrapCanvasText(ctx, poll.question, maxTextWidth, 2);
  const visibleOptions = poll.options.slice(0, 6);
  const optionHeight = 44;
  const height = padding * 2 + 24 + 18 + questionLines.length * 36 + 16 + visibleOptions.length * optionHeight + Math.max(0, visibleOptions.length - 1) * 10;
  const y = canvas.height - bottom - height;

  ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
  ctx.shadowBlur = 30;
  ctx.shadowOffsetY = 12;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
  drawRoundedRect(ctx, x, y, width, height, 18);
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 18);
  ctx.stroke();

  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#67e8f9';
  ctx.font = '900 20px Inter, Arial, sans-serif';
  ctx.fillText(poll.status === 'open' ? 'LIVE POLL' : 'POLL RESULTS', x + padding, y + padding + 20);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.68)';
  ctx.font = '800 20px Inter, Arial, sans-serif';
  const votesLabel = `${poll.totalVotes} vote${poll.totalVotes === 1 ? '' : 's'}`;
  ctx.fillText(votesLabel, x + width - padding - ctx.measureText(votesLabel).width, y + padding + 20);

  ctx.fillStyle = 'white';
  ctx.font = '800 30px Inter, Arial, sans-serif';
  questionLines.forEach((line, index) => {
    ctx.fillText(line, x + padding, y + padding + 64 + index * 36);
  });

  let optionY = y + padding + 64 + questionLines.length * 36 + 14;
  for (const option of visibleOptions) {
    const percent = poll.totalVotes > 0 ? Math.round((option.votes / poll.totalVotes) * 100) : 0;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    drawRoundedRect(ctx, x + padding, optionY, maxTextWidth, optionHeight, 10);
    ctx.fillStyle = 'rgba(103, 232, 249, 0.25)';
    drawRoundedRect(ctx, x + padding, optionY, Math.max(6, (maxTextWidth * percent) / 100), optionHeight, 10);

    ctx.fillStyle = 'white';
    ctx.font = '800 23px Inter, Arial, sans-serif';
    const percentText = `${percent}%`;
    const percentWidth = ctx.measureText(percentText).width;
    ctx.fillText(
      truncateCanvasText(ctx, option.text, maxTextWidth - percentWidth - 34),
      x + padding + 16,
      optionY + 29
    );

    ctx.fillStyle = '#cffafe';
    ctx.font = '900 22px Inter, Arial, sans-serif';
    ctx.fillText(percentText, x + padding + maxTextWidth - percentWidth - 16, optionY + 29);
    optionY += optionHeight + 10;
  }

  ctx.restore();
  return height;
}

function drawBroadcastReactions(
  ctx: CanvasRenderingContext2D,
  reactions: FloatingReaction[],
  now: number
) {
  if (reactions.length === 0) return;

  const canvas = getContextCanvasSize(ctx);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const item of reactions) {
    const elapsed = now - item.createdAt - item.delayMs;
    if (elapsed < 0 || elapsed > REACTION_OVERLAY_DURATION_MS) continue;

    const progress = elapsed / REACTION_OVERLAY_DURATION_MS;
    const eased = 1 - Math.pow(1 - progress, 3);
    const x = (item.lane / 100) * canvas.width + Math.sin(progress * Math.PI * 2) * 28;
    const y = canvas.height - 80 - eased * 420;
    const opacity = progress < 0.14
      ? progress / 0.14
      : Math.max(0, 1 - Math.max(0, progress - 0.72) / 0.28);
    const scale = 0.78 + Math.sin(Math.min(progress, 1) * Math.PI) * 0.28;
    const emoji = CHAT_REACTION_EMOJIS[item.reaction];

    ctx.globalAlpha = Math.min(1, opacity);
    ctx.font = `${Math.round(item.size * 2.1 * scale)}px Apple Color Emoji, Segoe UI Emoji, Noto Color Emoji, sans-serif`;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.38)';
    ctx.shadowBlur = 22;
    ctx.shadowOffsetY = 10;
    ctx.fillText(emoji, x, y);
  }
  ctx.restore();
}

function getStreamScreenCountdownLabel(screen: ActiveStreamScreen, now: number): string {
  if (screen.kind !== 'starting' || screen.countdownSeconds === undefined) {
    return screen.kind === 'starting' ? 'Starting Soon' : 'Stream Ending';
  }
  const elapsedSeconds = Math.floor((now - screen.activatedAtMs) / 1000);
  const remaining = Math.max(0, screen.countdownSeconds - elapsedSeconds);
  if (remaining <= 0) return 'Starting Soon';
  return `Starting in ${formatTimerTime(remaining)}`;
}

function drawStreamScreen(
  ctx: CanvasRenderingContext2D,
  screen: ActiveStreamScreen,
  logoImage: HTMLImageElement | null,
  now: number
) {
  const { width, height } = getContextCanvasSize(ctx);
  const brandColor = screen.brandColor || '#a78bfa';
  // Authored for 1080p landscape; portrait keeps the sizes and moves the block down to its middle.
  const offsetY = Math.max(0, (height - 1080) / 2);

  ctx.save();

  const vignette = ctx.createRadialGradient(width / 2, height / 2 - 80, 220, width / 2, height / 2, Math.max(width, height) * 0.51);
  vignette.addColorStop(0, 'rgba(255, 255, 255, 0.02)');
  vignette.addColorStop(0.58, 'rgba(2, 6, 23, 0.14)');
  vignette.addColorStop(1, 'rgba(2, 6, 23, 0.58)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = 'rgba(2, 6, 23, 0.24)';
  ctx.fillRect(0, 0, width, height);

  const contentWidth = Math.min(1320, width - 120);
  const centerX = width / 2;
  let cursorY = 256 + offsetY;

  if (screen.logoUrl && logoImage?.complete && logoImage.naturalWidth > 0) {
    const maxLogoWidth = 340;
    const maxLogoHeight = 116;
    const logoScale = Math.min(1, maxLogoWidth / logoImage.naturalWidth, maxLogoHeight / logoImage.naturalHeight);
    const logoWidth = logoImage.naturalWidth * logoScale;
    const logoHeight = logoImage.naturalHeight * logoScale;
    ctx.globalAlpha = 0.96;
    ctx.drawImage(logoImage, centerX - logoWidth / 2, cursorY - logoHeight / 2, logoWidth, logoHeight);
    ctx.globalAlpha = 1;
    cursorY += logoHeight / 2 + 82;
  }

  const label = getStreamScreenCountdownLabel(screen, now).toUpperCase();
  ctx.font = '900 27px Inter, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const labelWidth = Math.min(520, Math.max(250, Math.ceil(ctx.measureText(label).width + 64)));
  const labelHeight = 56;
  ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 10;
  ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
  drawRoundedRect(ctx, centerX - labelWidth / 2, cursorY - labelHeight / 2, labelWidth, labelHeight, 18);
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = `${brandColor}bb`;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(centerX - labelWidth / 2, cursorY - labelHeight / 2, labelWidth, labelHeight, 18);
  ctx.stroke();
  ctx.fillStyle = '#f8fafc';
  ctx.fillText(label, centerX, cursorY + 1);

  cursorY += 132;
  ctx.font = '900 88px Inter, Arial, sans-serif';
  ctx.fillStyle = 'white';
  ctx.textBaseline = 'top';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.34)';
  ctx.shadowBlur = 32;
  ctx.shadowOffsetY = 14;
  const headlineLines = wrapCanvasText(ctx, screen.headline, contentWidth, 2);
  headlineLines.forEach((line, index) => {
    ctx.fillText(line, centerX, cursorY + index * 100);
  });

  cursorY += Math.max(1, headlineLines.length) * 100 + 30;
  ctx.shadowColor = 'transparent';
  ctx.font = '600 38px Inter, Arial, sans-serif';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
  const messageLines = wrapCanvasText(ctx, screen.message, Math.min(980, width - 120), 2);
  messageLines.forEach((line, index) => {
    ctx.fillText(line, centerX, cursorY + index * 52);
  });

  const accentWidth = 420;
  const accentY = 884 + offsetY;
  const accent = ctx.createLinearGradient(centerX - accentWidth / 2, accentY, centerX + accentWidth / 2, accentY);
  accent.addColorStop(0, 'rgba(255, 255, 255, 0)');
  accent.addColorStop(0.5, brandColor);
  accent.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = accent;
  drawRoundedRect(ctx, centerX - accentWidth / 2, accentY, accentWidth, 8, 4);

  ctx.restore();
}

export function useCompositor({
  outputStreamRef,
  drawRate = COMPOSITOR_FPS,
  containerRef,
  mediaSourceRef,
  outputSize,
  isActive,
  banners,
  lowerThirds,
  timers,
  tickers,
  widgets = [],
  activeMedia,
  activeMediaSlideIndex = 0,
  highlightedComment,
  highlightedQA,
  highlightedPoll,
  floatingReactions = [],
  caption,
  stageBackground,
  brandColor = '#3b82f6',
  logoUrl,
  logoPlacement = 'top-right',
  logoPosition = null,
  logoSize = 'medium',
  logoOpacity = DEFAULT_LOGO_OPACITY,
  streamScreen,
  sceneTransition = null,
  orientation = 'landscape',
  brandFontFamily = null,
  chatOverlay = null,
  widgetCaptureSources,
}: CompositorProps) {
  const qrOverlays = useMemo(() => new Map(
    widgets.filter(widget => widget.kind === 'qr' && widget.visible)
      .map(widget => [widget.id, createOverlayQrCanvas(widget.url)]),
  ), [widgets]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const notifyProgramPaint = useRef<(() => void) | null>(null);
  const internalStreamRef = useRef<MediaStream | null>(null);
  const compositeStreamRef = outputStreamRef ?? internalStreamRef;
  const logoImageRef = useRef<HTMLImageElement | null>(null);
  const backgroundImageRef = useRef<HTMLImageElement | null>(null);
  const activePresentationSlideImageRef = useRef<HTMLImageElement | null>(null);
  const lowerThirdPresenceRef = useRef(new OverlayPresenceTracker<LowerThirdData>(LOWER_THIRD_CANVAS_EXIT_MS));
  // When each banner and ticker appeared: their scrolling starts from there.
  const bannerPresenceRef = useRef(new OverlayPresenceTracker<BannerData>(0));
  const tickerPresenceRef = useRef(new OverlayPresenceTracker<TickerData>(0));
  const layoutCacheRef = useRef(new CompositorLayoutCache<CompositorStagePlan>());
  // Chat overlay layout: redone only when comments, settings, size or fonts change, never per frame.
  const chatOverlayLayoutRef = useRef(createChatOverlayLayoutCache());
  const activePresentationSlideImageUrl = getPresentationSlideImageUrl(activeMedia, activeMediaSlideIndex);

  useEffect(() => {
    // The logo on air stays until its replacement has loaded (no blank frames in the stream).
    if (!logoUrl) {
      logoImageRef.current = null;
      return;
    }

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = logoUrl;
    img.onload = () => {
      if (!cancelled) logoImageRef.current = img;
    };
    img.onerror = () => {
      if (!cancelled) logoImageRef.current = null;
    };
    return () => {
      cancelled = true;
    };
  }, [logoUrl]);

  useEffect(() => {
    // Likewise the background picture: keep painting it until the next one has loaded.
    if (stageBackground?.type !== 'image' || !stageBackground.value) {
      backgroundImageRef.current = null;
      return;
    }

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = stageBackground.value;
    img.onload = () => {
      if (!cancelled) backgroundImageRef.current = img;
    };
    img.onerror = () => {
      if (!cancelled) backgroundImageRef.current = null;
    };
    return () => {
      cancelled = true;
    };
  }, [stageBackground]);

  useEffect(() => {
    activePresentationSlideImageRef.current = null;
    if (!activePresentationSlideImageUrl) return;

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = activePresentationSlideImageUrl;
    img.onload = () => {
      if (!cancelled) activePresentationSlideImageRef.current = img;
    };
    img.onerror = () => {
      if (!cancelled) activePresentationSlideImageRef.current = null;
    };
    return () => {
      cancelled = true;
    };
  }, [activePresentationSlideImageUrl]);

  const programSize = outputSize ?? getProgramCanvasSize(orientation);
  useEffect(() => () => {
    compositeStreamRef.current?.getTracks().forEach((track) => track.stop());
    compositeStreamRef.current = null;
    notifyProgramPaint.current = null;
    canvasRef.current = null;
  }, [compositeStreamRef]);
  useEffect(() => {
    // One canvas and one captured stream for the studio's lifetime: the relay,
    // recordings and the program return keep their track when the orientation
    // changes, and the track's frames simply take the new size.
    let canvas = canvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.width = programSize.width;
      canvas.height = programSize.height;
      canvasRef.current = canvas;
      // Capture the canvas video stream at 30 fps
      try {
        compositeStreamRef.current = canvas.captureStream(COMPOSITOR_FPS);
        const programTrack = compositeStreamRef.current.getVideoTracks()[0];
        if (useFlushableOpusRecording && programTrack) notifyProgramPaint.current = registerRecordingPaintTrack(programTrack, canvas);
      } catch (err) {
        console.warn('captureStream not supported in this environment');
      }
    } else if (canvas.width !== programSize.width || canvas.height !== programSize.height) {
      canvas.width = programSize.width;
      canvas.height = programSize.height;
    }
    layoutCacheRef.current.invalidate(performance.now());
  }, [programSize, compositeStreamRef]);

  const drawLoop = useCallback(() => {
    if (!canvasRef.current || !containerRef.current) return;
    // The capture canvas is already detached from the DOM. Drawing on it
    // directly avoids allocating and blitting a second full-size bitmap each tick.
    const ctx = canvasRef.current.getContext('2d');
    if (!ctx) return;
    const mediaSource = mediaSourceRef?.current ?? containerRef.current;
    const backgroundVideo = mediaSource.querySelector<HTMLVideoElement>('.studio-stage-background-video');

    // 1. Clear & stage background
    if (streamScreen) {
      const clip = mediaSource.querySelector<HTMLVideoElement>('video[data-broadcast-screen-video]');
      if (clip && !clip.paused && !clip.ended && canDrawMediaVideo(clip, window.location.href) && clip.readyState >= clip.HAVE_CURRENT_DATA) {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        if (drawVideoElementFrame(ctx, clip, 0, 0, ctx.canvas.width, ctx.canvas.height, 'contain')) return true;
      }
      drawStageBackground(ctx, streamScreen.background, backgroundImageRef.current);
      drawStreamScreen(ctx, streamScreen, logoImageRef.current, Date.now());
      return true;
    }

    drawStageBackground(ctx, stageBackground, backgroundImageRef.current, backgroundVideo);

    const containerBounds = containerRef.current.getBoundingClientRect();
    const scales = getCompositorCoordinateScales(containerBounds, {
      width: containerRef.current.clientWidth,
      height: containerRef.current.clientHeight,
    }, { width: canvasRef.current.width, height: canvasRef.current.height });
    if (!scales) {
      return;
    }

    const { displayScaleX: scaleX, displayScaleY: scaleY, logicalScaleX, logicalScaleY } = scales;

    const container = containerRef.current;
    const now = performance.now();
    // Tile rectangles, clips, fit and fades are read from the DOM only when the
    // layout changes or animates; otherwise the cached plan is drawn.
    const stagePlan = layoutCacheRef.current.get(now, () => {
      // The stage fades when the presenting view changes; the broadcast fades with it.
      const stageLayer = container.querySelector('[data-compositor-stage-layer]');
      const stageOpacity = stageLayer ? Number.parseFloat(getComputedStyle(stageLayer).opacity) : 1;
      const plans: CompositorVideoPlan[] = [];
      container.querySelectorAll('video').forEach((video) => {
        if (video.hasAttribute('data-compositor-output')) return;
        if (video.classList.contains('studio-stage-background-video')) return;
        if (activeMedia && video.closest('.studio-active-media')) return;
        if (video.closest(SCENE_TRANSITION_SELECTOR)) return;
        // Tiles and shared screens fade in and out on layout changes.
        const fade = getElementOpacity(video.closest('.studio-active-media, [data-stage-item-id]'));
        if (fade <= 0.01) return;
        const rect = video.getBoundingClientRect();
        plans.push({
          video,
          x: (rect.left - containerBounds.left) * scaleX,
          y: (rect.top - containerBounds.top) * scaleY,
          width: rect.width * scaleX,
          height: rect.height * scaleY,
          fade,
          // Mirror rounded and circular tile masks so the output matches the preview.
          clipShapes: getCompositorClipShapes(video, container, containerBounds, scales, now),
          objectFit: getCompositorVideoObjectFit(video),
        });
      });
      return {
        stageOpacity: Number.isFinite(stageOpacity) ? Math.min(1, Math.max(0, stageOpacity)) : 1,
        videos: plans,
      };
    }, () => hasLayoutAnimation(container.getAnimations?.({ subtree: true }) ?? []));
    ctx.save();
    ctx.globalAlpha = stagePlan.stageOpacity;

    // 2. Draw shared media first so participant PiP tiles can remain visible above it.
    if (activeMedia) {
      const mediaNode = containerRef.current.querySelector('.studio-active-media');
      ctx.save();
      ctx.globalAlpha *= getElementOpacity(mediaNode);
      drawActiveMediaOverlay(
        ctx,
        activeMedia,
        mediaNode,
        containerBounds,
        scaleX,
        scaleY,
        activePresentationSlideImageRef.current,
        brandColor,
        activeMediaSlideIndex,
        mediaNode ? getCompositorClipShapes(mediaNode, containerRef.current, containerBounds, scales) : [],
        mediaSource.querySelector('.studio-active-media'),
      );
      ctx.restore();
    }

    // 3. Draw Videos mapped precisely from DOM coordinates
    stagePlan.videos.forEach((plan) => {
      const { video } = plan;
      if (!video.isConnected || isCompositorFeedbackSource(video.srcObject, compositeStreamRef.current)) return;
      // A file or URL video without CORS would taint the canvas and stop the
      // broadcast and recording for good; skip it instead.
      if (!video.srcObject && !canDrawMediaVideo(video, window.location.href)) return;
      const baseAlpha = ctx.globalAlpha;
      ctx.globalAlpha = baseAlpha * plan.fade;
      if (plan.clipShapes.length > 0) {
        ctx.save();
        applyCompositorClipShapes(ctx, plan.clipShapes);
        drawVideoElementFrame(ctx, video, plan.x, plan.y, plan.width, plan.height, plan.objectFit);
        ctx.restore();
      } else {
        drawVideoElementFrame(ctx, video, plan.x, plan.y, plan.width, plan.height, plan.objectFit);
      }
      ctx.globalAlpha = baseAlpha;
    });
    drawParticipantCards(ctx, containerRef.current, containerBounds, scaleX, scaleY, logicalScaleX, logicalScaleY);
    ctx.restore();

    // 4. Draw logo watermark with the same placement and max-size rules as the stage.
    const logoImage = logoImageRef.current;
    if (logoImage?.complete && logoImage.naturalWidth > 0) {
      const rect = getLogoCanvasRect({
        sourceWidth: logoImage.naturalWidth || logoImage.width,
        sourceHeight: logoImage.naturalHeight || logoImage.height,
        placement: logoPlacement,
        position: logoPosition,
        size: logoSize,
        scaleX: logicalScaleX,
        scaleY: logicalScaleY,
        outputWidth: canvasRef.current.width,
        outputHeight: canvasRef.current.height,
      });
      if (rect) {
        ctx.save();
        ctx.globalAlpha = normalizeLogoOpacity(logoOpacity);
        ctx.drawImage(logoImage, rect.x, rect.y, rect.width, rect.height);
        ctx.restore();
      }
    }

    const activeBanners = banners.filter(b => b.visible);
    const activeTickers = tickers.filter(t => t.visible);
    const activeLowerThird = lowerThirds.find(lt => lt.visible);
    const hasBottomBanner = activeBanners.some((banner) => banner.position !== 'top');
    // Overlays use the preview's CSS sizes, scaled from the stage to the output.
    const overlayScale: OverlayScale = { x: logicalScaleX, y: logicalScaleY };

    // On-screen chat: laid out once per change by the same function the preview uses.
    if (chatOverlay && chatOverlay.comments.length > 0) {
      const chatCanvas = getContextCanvasSize(ctx);
      const chatFontFamily = brandFontFamily || OVERLAY_FONT_FAMILY;
      const chatLayout = chatOverlayLayoutRef.current.get({
        comments: chatOverlay.comments,
        settings: chatOverlay.settings,
        canvas: chatCanvas,
        bottomInset: getChatOverlayInsetCss({ banner: hasBottomBanner, ticker: activeTickers.length > 0, lowerThird: Boolean(activeLowerThird) }) * logicalScaleY,
        fontFamily: chatFontFamily,
        measure: getSharedChatOverlayMeasure(),
      }, String(getChatOverlayFontRevision()));
      drawChatOverlay(ctx, chatLayout, chatFontFamily);
    }

    // Lower thirds slide, fade or bounce in and out as chosen; a hidden one
    // keeps drawing through its exit.
    const lowerThirdPresence = lowerThirdPresenceRef.current.update(
      activeLowerThird ? [{ id: activeLowerThird.id, data: activeLowerThird }] : [],
      now
    );
    lowerThirdPresence.forEach((item) => {
      ctx.save();
      drawLowerThird(ctx, item.data, brandColor, {
        hasBanner: hasBottomBanner,
        hasTicker: activeTickers.length > 0,
      }, getLowerThirdCanvasMotion(item.data, item.phase, now - item.since, overlayScale), brandFontFamily);
      ctx.restore();
    });

    // 4. Banners: top or bottom as placed, scrolling when set as a ticker.
    bannerPresenceRef.current.update(activeBanners.map((banner) => ({ id: banner.id, data: banner })), now)
      .forEach((item) => {
        if (item.phase === 'entering') drawBannerOverlay(ctx, item.data, now - item.since, overlayScale, brandFontFamily || undefined);
      });

    // 5. Tickers scroll at the preview's speed in their own colors.
    tickerPresenceRef.current.update(activeTickers.map((ticker) => ({ id: ticker.id, data: ticker })), now)
      .forEach((item) => {
        if (item.phase === 'entering') drawTickerOverlay(ctx, item.data, now - item.since, overlayScale, brandFontFamily || undefined);
      });

    widgets.filter((widget) => widget.visible).forEach((widget) => {
      if (widget.kind === 'qr') {
        const qrCanvas = qrOverlays.get(widget.id);
        if (qrCanvas) {
          const { x, y, size } = fitOverlayQr(getWidgetCanvasRect(widget, getContextCanvasSize(ctx)), widget.position);
          ctx.save();
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(qrCanvas, Math.round(x), Math.round(y), size, size);
          ctx.restore();
        }
        return;
      }
      const capture = widgetCaptureSources?.current.get(widget.id) ?? null;
      // A captured widget is drawn exactly where the stage shows it.
      const element = capture
        ? container.querySelector(`[${WIDGET_CAPTURE_ATTRIBUTE}="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(widget.id) : widget.id}"]`)
        : null;
      const bounds = element?.getBoundingClientRect();
      drawBroadcastWidgetOverlay(
        ctx,
        widget,
        brandColor,
        brandFontFamily || DEFAULT_CANVAS_FONT_FAMILY,
        capture,
        bounds && bounds.width > 0 && bounds.height > 0
          ? {
              x: (bounds.left - containerBounds.left) * scaleX,
              y: (bounds.top - containerBounds.top) * scaleY,
              width: bounds.width * scaleX,
              height: bounds.height * scaleY,
            }
          : null
      );
    });

    timers.filter((timer) => timer.visible).forEach((timer) => {
      drawBroadcastTimer(ctx, timer, brandColor, {
        hasBanner: hasBottomBanner,
        hasTicker: activeTickers.length > 0,
        hasLowerThird: Boolean(activeLowerThird),
      });
    });

    if (caption) {
      drawLiveCaption(ctx, caption, brandColor, {
        hasBanner: hasBottomBanner,
        hasTicker: activeTickers.length > 0,
        hasLowerThird: Boolean(activeLowerThird),
        hasCenterOverlay: Boolean(highlightedComment),
      });
    }

    const reservedBottom = hasBottomBanner ? 204 : activeTickers.length > 0 ? 84 : 48;
    let leftOverlayBottom = reservedBottom;
    if (highlightedPoll) {
      leftOverlayBottom += drawBroadcastPoll(ctx, highlightedPoll, brandColor, leftOverlayBottom) + 24;
    }
    if (highlightedQA) {
      drawBroadcastQA(ctx, highlightedQA, brandColor, leftOverlayBottom);
    }
    if (highlightedComment) {
      drawBroadcastComment(ctx, highlightedComment, Math.max(reservedBottom, 96));
    }
    drawBroadcastReactions(ctx, floatingReactions, Date.now());

    // 6. Scene transitions run over the whole program, as on the stage.
    if (sceneTransition) {
      drawSceneTransitionOverlay(ctx, sceneTransition, now, brandColor, overlayScale, () => {
        const stinger = mediaSource.querySelector(`${SCENE_TRANSITION_SELECTOR} video`) as HTMLVideoElement | null;
        if (!stinger || !canDrawMediaVideo(stinger, window.location.href)) return false;
        return drawVideoElementFrame(ctx, stinger, 0, 0, ctx.canvas.width, ctx.canvas.height, 'cover');
      });
    }
    return true;
  }, [containerRef, compositeStreamRef, mediaSourceRef, banners, lowerThirds, timers, tickers, widgets, qrOverlays, activeMedia, activeMediaSlideIndex, highlightedComment, highlightedQA, highlightedPoll, floatingReactions, caption, stageBackground, brandColor, logoPlacement, logoPosition, logoSize, logoOpacity, streamScreen, sceneTransition, brandFontFamily, chatOverlay, widgetCaptureSources]);

  // Frames come from a worker timer at the output rate, not requestAnimationFrame,
  // so the stream and recording keep moving when the studio tab is hidden or covered.
  const drawLoopRef = useRef(drawLoop);
  drawLoopRef.current = drawLoop;
  useEffect(() => {
    if (!isActive || drawRate <= 0) return;
    let cancelled = false;
    let ticker: ReturnType<typeof createFrameTicker> | null = null;
    // Canvas text falls back to Arial if drawn before Inter loads; wait for
    // the faces (bounded, so a missing font never holds the program back).
    void loadCanvasFonts().then(() => {
      if (cancelled) return;
      ticker = createFrameTicker(drawRate, () => {
        if (drawLoopRef.current()) notifyProgramPaint.current?.();
      });
    });
    return () => {
      cancelled = true;
      ticker?.stop();
    };
  }, [drawRate, isActive]);

  // The cached stage plan is rebuilt while the stage layout changes.
  useEffect(() => {
    const container = containerRef.current;
    if (!isActive || !container) return;
    const cache = layoutCacheRef.current;
    cache.invalidate(performance.now());
    return observeCompositorLayout(container, () => cache.invalidate(performance.now()));
  }, [containerRef, isActive]);

  const waitForProgramFrames = useCallback((signal: AbortSignal) => {
    const track = compositeStreamRef.current?.getVideoTracks()[0];
    return track ? waitForProgramCapture(track, signal) : Promise.resolve(false);
  }, []);

  return { compositeStreamRef, compositeCanvasRef: canvasRef, waitForProgramFrames };
}
