import type { RtmpRelayStats } from '../hooks/useRtmpRelay.ts';
import { PROGRAM_RETURN_FPS } from './programReturn.ts';

export const COMPOSITOR_FPS = 30;

/**
 * Offline program recordings need the same composed video frames as a live
 * stream, and so does the program return that backstage guests watch (also
 * before the show goes live).
 */
export function shouldRunCompositor(state: { live: boolean; mixRecording: boolean; localRecording: boolean; programReturn?: boolean }): boolean {
  return state.live || state.mixRecording || state.localRecording || Boolean(state.programReturn);
}

type ProgramDemand = {
  relayStatus: RtmpRelayStats['status'];
  startingHere: boolean;
  preparingRecording: boolean;
  mixRecording: boolean;
  localRecording: boolean;
  programReturn: boolean;
};

/** A room-wide LIVE badge alone never needs a local program encoder. A
 * receiver watches the real stage or a return feed. Only the sending browser
 * draws a full-rate program, including startup and transport reconnection. */
export function programDrawRate(demand: ProgramDemand) {
  const { relayStatus, startingHere, preparingRecording, mixRecording, localRecording, programReturn } = demand;
  const live = startingHere || relayStatus === 'connecting' || relayStatus === 'live';
  if (preparingRecording || shouldRunCompositor({ live, mixRecording, localRecording })) return COMPOSITOR_FPS;
  return programReturn ? PROGRAM_RETURN_FPS : 0;
}
