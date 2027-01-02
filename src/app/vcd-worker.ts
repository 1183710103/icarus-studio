/*
 * Dedicated Web Worker entry for streaming VCD parsing.
 * Owns the VcdParser and emits incremental serializable deltas to the renderer.
 */
import { createVcdWorkerState, handleVcdWorkerRequest, type VcdWorkerResponse } from './vcd-worker-core';

const worker = self as DedicatedWorkerGlobalScope;
const state = createVcdWorkerState();

worker.onmessage = (event: MessageEvent) => {
  const response: VcdWorkerResponse | null = handleVcdWorkerRequest(state, event.data);
  if (response) worker.postMessage(response);
};
