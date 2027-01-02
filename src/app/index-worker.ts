/*
 * Dedicated Web Worker for the lightweight Verilog project index.
 * Request/response messages carry a protocol version and request id; the
 * renderer falls back to synchronous indexing if the worker is unavailable or
 * returns an invalid/error response.
 */
import {
  buildProjectIndex, serializeProjectIndex, INDEX_WORKER_PROTOCOL_VERSION,
  type IndexWorkerRequest, type IndexWorkerResponse,
} from './verilog-index';

const worker = self as DedicatedWorkerGlobalScope;

worker.onmessage = (event: MessageEvent<IndexWorkerRequest>) => {
  const request = event.data;
  if (!request || request.type !== 'build') return;
  const reply = (response: IndexWorkerResponse) => worker.postMessage(response);
  if (request.version !== INDEX_WORKER_PROTOCOL_VERSION || typeof request.requestId !== 'number') {
    reply({
      type: 'error', version: INDEX_WORKER_PROTOCOL_VERSION, requestId: Number(request.requestId) || 0,
      error: '索引协议版本不匹配',
    });
    return;
  }
  try {
    const index = buildProjectIndex(request.files ?? [], request.options ?? {});
    reply({
      type: 'result', version: INDEX_WORKER_PROTOCOL_VERSION, requestId: request.requestId,
      index: serializeProjectIndex(index),
    });
  } catch (error) {
    reply({
      type: 'error', version: INDEX_WORKER_PROTOCOL_VERSION, requestId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
