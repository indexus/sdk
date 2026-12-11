
/** A read stopped by its caller: the error every canceled read rejects with. */
export function canceledRead(signal) {
  if (signal?.reason?.code === "ETIMEDOUT") return signal.reason;
  return Object.assign(new Error("Read canceled"), { name: "AbortError", code: "ERR_CANCELED" });
}

/** Throws the canceled-read error once `signal` is aborted. */
export function checkRead(signal) {
  if (signal?.aborted) throw canceledRead(signal);
}

/** A read stopped by its caller (its signal, or the transport's abort), not a failure. */
export function isCanceled(error, signal) {
  return (
    signal?.aborted === true ||
    error?.name === "AbortError" ||
    error?.name === "CanceledError" ||
    error?.code === "ERR_CANCELED"
  );
}

/**
 * A failure worth another attempt: a busy or failing node, a timeout or a
 * cancellation. Load and cancellation are not evidence that a peer left the
 * mesh: evicting it made one slow read hide its zones for the rest of the
 * session.
 */
export function transientFailure(error) {
  return (
    [408, 429, 500, 502, 503, 504].includes(error?.response?.status) ||
    ["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"].includes(error?.code)
  );
}

/** The one fetch path of the SDK: address, authorization, cancellation and deadline of a peer call. */
export function peerUrl(protocol, ip, port, path, gateway) {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  if (typeof gateway === "string" && gateway) {
    const host = encodeURIComponent(String(ip || "").trim() || "127.0.0.1");
    return `${gateway.replace(/\/$/, "")}/${host}/${port}${suffix}`;
  }
  return `${protocol}://${ip.includes(":") ? `[${ip}]` : ip}:${port}${suffix}`;
}

export function authHeaders(extra = {}) {
  const token = globalThis.__INDEXUS_BEARER__ || globalThis.process?.env?.INDEXUS_BEARER;
  return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
}

/**
 * The peer that holds a zone, from `X-Indexus-Owner` (`ip|port`) and
 * `X-Indexus-Owner-Name` (its id): on a 409 of a `mode=local` read, and after
 * a write a node relayed.
 * @param {Record<string, string>} headers lowercased
 * @returns {{ name: string, ip: string, port: number } | null}
 */
export function ownerFromHeaders(headers) {
  const name = headers?.["x-indexus-owner-name"];
  const [ip, port] = String(headers?.["x-indexus-owner"] ?? "").split("|");
  if (!name || !ip || !(Number(port) > 0)) return null;
  return { name, ip, port: Number(port) };
}

// Errors keep the shape the read path tests (network/helpers.js
// transientFailure): `response.status` for an HTTP error, `code`
// ECONNABORTED for a timeout, ERR_CANCELED for an abort, ERR_NETWORK when no
// answer came.
function transportError(message, code, response) {
  return Object.assign(new Error(message), { code, ...(response && { response }) });
}

function headersObject(headers) {
  const out = {};
  for (const [key, value] of headers) out[key.toLowerCase()] = value;
  return out;
}

/**
 * One peer call. `config`: `method` (default GET), `body`, `params` (query),
 * `headers`, `timeout`, `redirect`, `contentType`, the type a successful
 * answer with a body must have, and `consume`, which takes the successful
 * Response and streams its body past the deadline (it only bounds the wait
 * for the headers). Resolves `{status, headers, data, owner}`: `data` is the
 * body as an ArrayBuffer, or what `consume` returned; `headers` are lowercased. A non-2xx
 * status rejects with `error.response`, whose `data` is the text/plain reason.
 */
export async function requestPeer(url, options = {}, config = {}) {
  const limit = options.timeoutMs ?? config.timeout ?? 15000;
  const timeout = Number.isFinite(limit) ? Math.max(1, limit) : 15000;
  const signal = options.signal;
  if (signal?.aborted) throw canceledRequest();
  if (config.params) url += (url.includes("?") ? "&" : "?") + new URLSearchParams(config.params);
  const init = { method: (config.method ?? "get").toUpperCase(), headers: authHeaders(config.headers) };
  if (config.redirect) init.redirect = config.redirect;
  if (config.body !== undefined) init.body = config.body;
  const controller = new AbortController();
  let timedOut = false,
    consuming = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const answer = await fetch(url, { ...init, signal: controller.signal });
    const headers = headersObject(answer.headers);
    const owner = ownerFromHeaders(headers);
    if (!answer.ok) {
      const response = { status: answer.status, headers, owner, data: await answer.text() };
      const code = answer.status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST";
      throw transportError(`Request failed with status code ${answer.status}`, code, response);
    }
    const type = headers["content-type"]?.split(";")[0].trim().toLowerCase();
    if (config.contentType && answer.status !== 204 && type !== config.contentType) {
      await answer.body?.cancel();
      throw transportError(`Expected ${config.contentType}, got ${type}`, "ERR_BAD_RESPONSE", {
        status: answer.status,
        headers,
        owner,
      });
    }
    if (!config.consume) {
      return { status: answer.status, headers, owner, data: await answer.arrayBuffer() };
    }
    clearTimeout(timer);
    consuming = true;
    try {
      return { status: answer.status, headers, owner, data: await config.consume(answer) };
    } catch (error) {
      await answer.body?.cancel().catch(() => {});
      throw error;
    }
  } catch (error) {
    if (error?.response || consuming) throw error;
    if (timedOut) throw transportError(`timeout of ${timeout}ms exceeded`, "ECONNABORTED");
    if (signal?.aborted) throw canceledRequest();
    throw transportError(error?.message ?? "Network Error", "ERR_NETWORK");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function canceledRequest() {
  return Object.assign(new Error("canceled"), { name: "CanceledError", code: "ERR_CANCELED" });
}

export function waitForRetry(ms, signal) {
  checkRead(signal);
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(canceledRead(signal));
    const timer = setTimeout(() => finish(), ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
