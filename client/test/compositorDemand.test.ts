import assert from 'node:assert/strict';
import { it } from 'node:test';
import { programDrawRate, shouldRunCompositor } from '../src/utils/compositorDemand.ts';

it('renders video during offline mixed and local recordings, not only live broadcasts', () => {
  assert.equal(shouldRunCompositor({ live: false, mixRecording: true, localRecording: false }), true);
  assert.equal(shouldRunCompositor({ live: false, mixRecording: false, localRecording: true }), true);
  assert.equal(shouldRunCompositor({ live: true, mixRecording: false, localRecording: false }), true);
  assert.equal(shouldRunCompositor({ live: false, mixRecording: false, localRecording: false }), false);
  assert.equal(shouldRunCompositor({ live: false, mixRecording: false, localRecording: false, programReturn: true }), true);
  assert.equal(shouldRunCompositor({ live: false, mixRecording: false, localRecording: false, programReturn: false }), false);
});

const idle = {
  relayStatus: 'idle' as const, startingHere: false, preparingRecording: false,
  mixRecording: false, localRecording: false, programReturn: false,
};

it('receiving a live room does not render it again, including a failed local relay', () => {
  assert.equal(programDrawRate(idle), 0);
  assert.equal(programDrawRate({ ...idle, relayStatus: 'error' }), 0);
  assert.equal(programDrawRate({ ...idle, programReturn: true }), 15);
});

it('starting, sending, reconnecting and recording take priority over the return-only rate', () => {
  for (const programReturn of [true, false]) {
    const state = { ...idle, programReturn };
    assert.equal(programDrawRate({ ...state, startingHere: true }), 30);
    assert.equal(programDrawRate({ ...state, relayStatus: 'connecting' }), 30);
    assert.equal(programDrawRate({ ...state, relayStatus: 'live' }), 30);
    assert.equal(programDrawRate({ ...state, preparingRecording: true }), 30);
    assert.equal(programDrawRate({ ...state, localRecording: true }), 30);
    assert.equal(programDrawRate({ ...state, mixRecording: true }), 30);
  }
});
