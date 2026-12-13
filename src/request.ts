import { addAbortSignal, Readable } from "node:stream";
import type { Response } from "node-fetch";
import { EndpointResponseTooLargeError, EndpointTimeoutError } from "./request-errors.js";
import ProcessorContext from "./context.js";
import { deleteHeader, EndpointMethod, getHeader, PipelineHeaders } from "./pipeline.js";
import Platform from "./platform.js";
import { PermanentDeliveryError } from "./delivery.js";

export function endpointTimeoutMs(): number {
  const value = Number(process.env.SWAYER_ENDPOINT_TIMEOUT_MS ?? "135000");
  if (!Number.isFinite(value) || value <= 0) {
    throw new PermanentDeliveryError("SWAYER_ENDPOINT_TIMEOUT_MS must be a positive number");
  }
  return value;
}

function endpointMaxResponseBytes(): number {
  const value = Number(process.env.SWAYER_ENDPOINT_MAX_RESPONSE_BYTES ?? 16 * 1024 * 1024);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new PermanentDeliveryError("SWAYER_ENDPOINT_MAX_RESPONSE_BYTES must be a positive integer");
  }
  return value;
}

async function readResponseBody(res: Response, maxResponseBytes: number): Promise<Buffer> {
  if (res.size === maxResponseBytes) return Buffer.from(await res.arrayBuffer());

  // node-fetch does not propagate its size option to data: URLs. Other fetch
  // implementations may also construct their own Response without the limit.
  const body = res.body as Readable | null;
  if (!body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of body) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxResponseBytes) {
      body.destroy();
      throw new EndpointResponseTooLargeError(maxResponseBytes);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
}

async function fetchOnce(
  step: EndpointMethod,
  headers: PipelineHeaders,
  context: ProcessorContext,
  platform: Platform,
  executionSignal?: AbortSignal,
) {
  const timeoutMs = endpointTimeoutMs();
  const maxResponseBytes = endpointMaxResponseBytes();
  const controller = new AbortController();
  const abortExecution = () => controller.abort(executionSignal?.reason);
  if (executionSignal?.aborted) {
    abortExecution();
  } else {
    executionSignal?.addEventListener("abort", abortExecution, { once: true });
  }
  let deadlineExpired = false;
  const timeout = setTimeout(() => {
    deadlineExpired = true;
    controller.abort();
  }, timeoutMs);
  try {
    // One fetch per pipeline delivery is intentional. The queue redelivers an
    // unknown outcome; retrying here would multiply attempts across layers.
    const res = await platform.fetch(step.endpoint, {
      method: step.method,
      headers,
      body: context.input,
      agent: platform.getAgent?.(step.endpoint),
      signal: controller.signal,
      size: maxResponseBytes,
    });
    const body = res.body as Readable | null;
    if (!res.ok) {
      body?.destroy();
      return res;
    }
    // node-fetch stops listening after the wire response ends; also cover any
    // remaining work in its decoded response stream.
    if (body) addAbortSignal(controller.signal, body);
    context.output = await readResponseBody(res, maxResponseBytes);
    return res;
  } catch (error) {
    if (deadlineExpired && !executionSignal?.aborted) throw new EndpointTimeoutError(timeoutMs);
    if ((error as { type?: unknown })?.type === "max-size") {
      throw new EndpointResponseTooLargeError(maxResponseBytes);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    executionSignal?.removeEventListener("abort", abortExecution);
  }
}

export async function requestEndpointMethodWithContext(
  step: EndpointMethod,
  topHeaders: PipelineHeaders | undefined,
  context: ProcessorContext,
  platform: Platform,
  executionSignal?: AbortSignal,
) {
  const method = step.method?.toUpperCase();
  const bodyless = method === "GET" || method === "HEAD";
  const inherited: PipelineHeaders = { ...(context.headers ?? {}) };
  if (!bodyless && step.body !== undefined) {
    // The previous response's Content-Type describes its body, not this step's
    deleteHeader(inherited, "content-type");
  }
  const headers: PipelineHeaders = {};
  Object.assign(headers, inherited);
  if (topHeaders) {
    Object.assign(headers, topHeaders);
  }
  if (step.headers) {
    Object.assign(headers, step.headers);
  }
  // Content-Length describes the previous response on the wire, not this
  // request; fetch computes it from the actual body, if there is one.
  deleteHeader(headers, "content-length");
  if (bodyless) {
    context.input = undefined;
  } else if (typeof step.body === "object") {
    context.input = JSON.stringify(step.body);
    if (getHeader(headers, "content-type") === undefined) {
      headers["Content-Type"] = "application/json";
    }
  } else if (step.body) {
    context.input = `${step.body}`;
    if (getHeader(headers, "content-type") === undefined) {
      headers["Content-Type"] = "text/plain;charset=UTF-8";
    }
  }
  return fetchOnce(step, headers, context, platform, executionSignal);
}
