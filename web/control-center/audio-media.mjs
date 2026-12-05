const CACHE_NAME = "enki-control-center-audio-v1";
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export function createAudioMedia(config, {
  fetch: fetcher = globalThis.fetch, caches = globalThis.caches,
  report = (entry) => console.warn("[audio]", entry), timeoutMs = 15000,
} = {}) {
  const states = new Map();
  const pending = new Map();
  let total = 0;
  const notify = (id, status, error) => {
    states.set(id, { status, ...(error ? { error: error.message } : {}) });
    if (error) report({ asset: id, status, error: error.message });
  };
  const key = (asset) => {
    const url = new URL(asset.url);
    url.searchParams.set("audioVersion", config.version);
    return url.href;
  };
  async function download(id) {
    const asset = config.assets[id];
    if (!asset) throw new Error(`Unknown audio asset: ${id}`);
    notify(id, "loading");
    let cache;
    if (caches) {
      try { cache = await caches.open(CACHE_NAME); }
      catch (error) { report({ status: "cache-unavailable", error: error.message }); }
    }
    const url = key(asset);
    let response;
    if (cache) {
      try { response = await cache.match(url); }
      catch (error) { report({ status: "cache-read-failed", error: error.message }); }
    }
    if (!response) response = await fetcher(url, { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`MP3 HTTP ${response.status}: ${id}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^(audio\/mpeg|audio\/mp3|application\/octet-stream)(;|$)/i.test(contentType)) throw new Error(`Not an MP3 response: ${id}`);
    // Bound streamed bodies as well as declared sizes.
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES || total + size > MAX_TOTAL_BYTES) {
        await reader.cancel();
        throw new Error(`Audio byte limit exceeded: ${id}`);
      }
      chunks.push(value);
    }
    if (total + size > MAX_TOTAL_BYTES) throw new Error(`Audio byte limit exceeded: ${id}`);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (!size) throw new Error(`Empty MP3: ${id}`);
    total += size;
    if (cache) {
      try {
        await cache.put(url, new Response(bytes, { headers: { "Content-Type": "audio/mpeg" } }));
        for (const request of await cache.keys()) {
          const old = new URL(request.url);
          if (old.pathname === new URL(url).pathname && old.searchParams.get("audioVersion") !== config.version) {
            await cache.delete(request);
          }
        }
      } catch (error) { report({ status: "cache-write-failed", error: error.message }); }
    }
    notify(id, "downloaded");
    return bytes.buffer;
  }
  function get(id) {
    if (!pending.has(id)) {
      pending.set(id, download(id).catch((error) => {
        pending.delete(id);
        notify(id, "failed", error);
        throw error;
      }));
    }
    return pending.get(id);
  }
  return {
    get,
    decoded: (id) => notify(id, "decoded"),
    failed: (id, error) => notify(id, "failed", error),
    diagnostics: () => Object.fromEntries(states),
    async preload() {
      for (const id of Object.keys(config.assets)) {
        try { await get(id); }
        catch { /* get reports the specific failure; other assets remain usable. */ }
      }
    },
  };
}
