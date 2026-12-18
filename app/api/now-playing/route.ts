// Server-side proxy that reads the "now playing" track title from a
// shoutcast/icecast stream's interleaved ICY metadata.
//
// How ICY metadata works:
// 1. Client sends an `Icy-MetaData: 1` request header.
// 2. Server responds with `icy-metaint: N`, meaning every Nth byte of the
//    body, a one-byte length prefix is followed by a metadata block.
// 3. The metadata block contains key='value';key='value';... pairs;
//    the one we want is `StreamTitle`.
//
// We read just enough bytes to grab one block and then close the
// connection, so this stays cheap per request. Results are cached for
// 25 seconds at the CDN so a station with 50 listeners doesn't hammer
// its origin.

export const runtime = "edge";

// Failure/empty answers were previously uncached, so every listener's 30s poll
// on a station without ICY metadata (or with a dead stream) re-opened the
// upstream connection. Cache them at the CDN too.
const SHORT_CACHE = { "Cache-Control": "s-maxage=60, stale-while-revalidate=120" };
const LONG_CACHE = { "Cache-Control": "s-maxage=3600, stale-while-revalidate=86400" };

// Real servers use 8-32 KB. The header is remote input, so cap it rather than
// let one station make us buffer megabytes.
const MAX_METAINT = 64 * 1024;

export async function GET(req: Request) {
  const requestUrl = new URL(req.url);
  const streamUrl = requestUrl.searchParams.get("url");

  if (!streamUrl || !/^https?:\/\//.test(streamUrl)) {
    return json({ title: null, error: "missing or invalid url" }, 400);
  }

  // Reject HTTP streams when the page is served over HTTPS — the browser
  // would block the audio anyway, no point fetching metadata for it.
  if (streamUrl.startsWith("http://") && requestUrl.protocol === "https:") {
    return json({ title: null, error: "http stream blocked on https page" }, 200, LONG_CACHE);
  }

  // One deadline for the whole exchange (connect, headers, and body reads),
  // so a slow-dripping stream can't hold the function open.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(streamUrl, {
      headers: { "Icy-MetaData": "1" },
      signal: controller.signal,
    });

    if (!resp.ok || !resp.body) {
      return json({ title: null, error: `stream returned ${resp.status}` }, 200, SHORT_CACHE);
    }

    const metaIntRaw = resp.headers.get("icy-metaint");
    const metaInt = metaIntRaw ? parseInt(metaIntRaw, 10) : 0;
    if (!Number.isFinite(metaInt) || metaInt < 1 || metaInt > MAX_METAINT) {
      // Stream doesn't expose (usable) ICY metadata: true for many HLS feeds
      // and a fair number of older shoutcast servers.
      await resp.body.cancel();
      return json({ title: null, reason: "no-icy-metadata" }, 200, LONG_CACHE);
    }

    const title = await readFirstMetadata(resp.body, metaInt);
    return json({ title }, 200, { "Cache-Control": "s-maxage=25, stale-while-revalidate=60" });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "fetch failed";
    return json({ title: null, error: msg }, 200, SHORT_CACHE);
  } finally {
    clearTimeout(timeout);
  }
}

async function readFirstMetadata(
  body: ReadableStream<Uint8Array>,
  metaInt: number,
): Promise<string | null> {
  const reader = body.getReader();
  // Maximum metadata block length per the ICY spec is 16 * 255 = 4080 bytes,
  // plus the one-byte length prefix. Allocate once and copy chunks in, so the
  // cost is linear in bytes read (re-concatenating on every chunk was
  // quadratic).
  const buf = new Uint8Array(metaInt + 1 + 4080);
  let len = 0;

  const fill = async (need: number): Promise<boolean> => {
    while (len < need) {
      const { value, done } = await reader.read();
      if (done || !value) return false;
      const n = Math.min(value.byteLength, buf.length - len);
      buf.set(value.subarray(0, n), len);
      len += n;
    }
    return true;
  };

  try {
    if (!(await fill(metaInt + 1))) return null;
    const metaLen = buf[metaInt] * 16;
    if (metaLen === 0) return null;
    if (!(await fill(metaInt + 1 + metaLen))) return null;
    const metaStr = new TextDecoder("utf-8", { fatal: false }).decode(
      buf.subarray(metaInt + 1, metaInt + 1 + metaLen),
    );
    return parseStreamTitle(metaStr);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseStreamTitle(meta: string): string | null {
  const match = meta.match(/StreamTitle='((?:[^'\\]|\\.)*)'/);
  if (!match) return null;
  const title = match[1].replace(/\\'/g, "'").trim();
  if (!title || title === "-" || /^unknown/i.test(title)) return null;
  return title;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
