const TUNNEL_SUFFIX = ".trycloudflare.com";
const JOB_ID = /^[a-f0-9]{64}$/;

function sendJson(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(value));
}

function isGridSplitOrigin(origin) {
  try {
    const url = new URL(origin || "");
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (
      host === "gridsplit-studio.vercel.app"
      || host === "gridsplit-kappa.vercel.app"
      || (host.startsWith("gridsplit-studio-") && host.endsWith(".vercel.app"))
      || (host.startsWith("gridsplit-") && host.endsWith("-somildholakias-projects.vercel.app"))
    );
  } catch { return false; }
}

function isGridSplitRequest(req) {
  const origin = req.headers?.origin;
  if (origin) return isGridSplitOrigin(origin);
  // Same-origin GET requests commonly omit Origin. Fetch Metadata is browser-set
  // and lets the read-only health, polling, and PNG requests remain usable.
  return String(req.headers?.["sec-fetch-site"] || "").toLowerCase() === "same-origin";
}

function validateEndpoint(value) {
  let url;
  try { url = new URL(String(value || "")); }
  catch { throw new Error("Enter the current HTTPS Cloudflare Quick Tunnel URL."); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || !host.endsWith(TUNNEL_SUFFIX) || host === "api.trycloudflare.com" || url.port || host.length <= TUNNEL_SUFFIX.length
    || (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash || url.username || url.password) {
    throw new Error("The image proxy only accepts a root HTTPS *.trycloudflare.com endpoint.");
  }
  return url.origin;
}

function readRequest(req, method) {
  if (method === "GET") {
    const url = new URL(req.url || "/", "https://gridsplit-studio.vercel.app");
    return { endpoint: url.searchParams.get("endpoint"), path: url.searchParams.get("path"), payload: undefined };
  }
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Expected a JSON request containing endpoint, path, and payload.");
  }
  return { endpoint: body.endpoint, path: body.path, payload: body.payload };
}

function allowedPath(method, path) {
  if (method === "GET" && path === "/v1/images/health") return true;
  if (method === "POST" && path === "/v1/images/jobs") return true;
  if (method === "POST" && path === "/v1/images/drive/uploads") return true;
  return method === "GET" && /^\/v1\/images\/jobs\/[a-f0-9]{64}(?:\/image)?$/.test(path);
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const method = String(req.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return sendJson(res, 405, { detail: "Method not allowed." });
  }
  if (!isGridSplitRequest(req)) {
    return sendJson(res, 403, { detail: "This image proxy only accepts requests from GridSplit Studio." });
  }

  let endpoint, path, payload;
  try {
    const input = readRequest(req, method);
    endpoint = validateEndpoint(input.endpoint);
    path = String(input.path || "");
    payload = input.payload;
    if (!allowedPath(method, path)) throw new Error("Unsupported image-generation API path.");
    if (method === "POST" && (!payload || typeof payload !== "object" || Array.isArray(payload))) {
      throw new Error("The image job request must contain a JSON object.");
    }
    if (method === "GET" && /\/jobs\/([^/]+)(?:\/image)?$/.test(path)
      && !JOB_ID.test(path.match(/\/jobs\/([^/]+)/)?.[1] || "")) {
      throw new Error("Invalid image job ID.");
    }
  } catch (error) {
    return sendJson(res, 400, { detail: error instanceof Error ? error.message : "Invalid proxy request." });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  try {
    const headers = {
      Accept: path.endsWith("/image") ? "image/png" : "application/json",
      "cf-skip-browser-warning": "true",
    };
    const options = { method, headers, signal: controller.signal, cache: "no-store", redirect: "error" };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(payload);
    }
    const upstream = await fetch(endpoint + path, options);
    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    if (contentType.toLowerCase().includes("text/html")) {
      return sendJson(res, 502, { detail: "Cloudflare returned its browser-warning page. Check that the Colab image notebook is still running and copy its latest URL." });
    }
    const body = Buffer.from(await upstream.arrayBuffer());
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Length", String(body.byteLength));
    return res.end(body);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return sendJson(res, timedOut ? 504 : 502, {
      detail: timedOut
        ? "The Colab image worker did not respond within 45 seconds. Check the same tunnel before retrying this job."
        : "GridSplit could not reach the Colab Quick Tunnel. The tunnel may have expired or its runtime may have stopped.",
    });
  } finally { clearTimeout(timeout); }
}
