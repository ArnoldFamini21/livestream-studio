import type { BroadcastAudioBus } from '../hooks/useBroadcastAudioBus.ts';
import {
  ProgramAudioMixer,
  type ProgramAudioInput,
  type ProgramAudioMixerChanges,
} from './programAudioMixer.ts';
import { connectSilentKeepAlive, createWebAudioProgramGraph, type WebAudioInputHandle } from './webAudioGraph.ts';
import { cloneRecordingMixTrack } from './recordingMixClock.ts';

/**
 * A mix with a stable output track: live inputs are added and swapped behind
 * it, and the media bus (effects, music, clips) is part of it unless
 * includeBus is false (the program return, whose receivers already hear the
 * bus in the host's own audio).
 */
export interface LiveAudioMix {
  readonly track: MediaStreamTrack;
  cloneTrack(): MediaStreamTrack;
  update(inputs: Iterable<ProgramAudioInput<MediaStreamTrack>>): ProgramAudioMixerChanges;
  clear(): void;
  dispose(): void;
}

export function createLiveAudioMix(
  bus: Pick<BroadcastAudioBus, 'getContext' | 'connectOutput'>,
  options: { includeBus?: boolean } = {}
): LiveAudioMix {
  const context = bus.getContext();
  const destination = context.createMediaStreamDestination();
  const track = destination.stream.getAudioTracks()[0];
  if (!track) throw new Error('Web Audio did not provide an output track.');

  const mixer = new ProgramAudioMixer<MediaStreamTrack, WebAudioInputHandle>(
    createWebAudioProgramGraph(context, destination)
  );
  const stopKeepAlive = connectSilentKeepAlive(context, destination);
  const disconnectBus = options.includeBus === false ? () => {} : bus.connectOutput(destination);
  let disposed = false;

  return {
    track,
    cloneTrack: () => cloneRecordingMixTrack(track, context),
    update(inputs) {
      if (disposed) return { added: [], removed: [], replaced: [], regained: [], failed: [] };
      return mixer.update(inputs);
    },
    clear() {
      mixer.clear();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mixer.clear();
      disconnectBus();
      stopKeepAlive();
      track.stop();
    },
  };
}
