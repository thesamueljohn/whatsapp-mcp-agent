import https from "node:https";
import type { IncomingMessage } from "node:http";
import { basename } from "node:path";
import { SsrfError, assertSafeUrl, guardedLookup, type Resolver } from "../security/ssrf.js";

export interface FetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Stop reading at maxBytes and return what arrived, instead of refusing a larger body. */
  truncate?: boolean;
  /** Test seams. Production uses https.request and DNS. */
  request?: typeof https.request;
  resolver?: Resolver;
}

export interface FetchedFile {
  data: Buffer;
  finalUrl: string;
  filename: string;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function filenameFrom(res: IncomingMessage, url: URL): string {
  const cd = res.headers["content-disposition"];
  const m = typeof cd === "string" ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd) : null;
  let name = m?.[1];
  if (name) {
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
  }
  return name || decodeURIComponent(basename(url.pathname)) || "download";
}

/** SSRF-safe HTTPS download: public addresses only, redirects re-validated, hard size and time limits. */
export async function safeFetch(rawUrl: string, opts: FetchOptions): Promise<FetchedFile> {
  const request = opts.request ?? https.request;
  const lookup = guardedLookup(opts.resolver);
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  let url = assertSafeUrl(rawUrl);

  for (let hop = 0; hop <= (opts.maxRedirects ?? 3); hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Download timed out");
    const result = await new Promise<{ redirect: string } | FetchedFile>((resolve, reject) => {
      const req = request(url, { method: "GET", lookup, agent: false, headers: { "user-agent": "whatsapp-agent/0.1", accept: "*/*", "accept-encoding": "identity" } } as https.RequestOptions, (res) => {
        const status = res.statusCode ?? 0;
        if (REDIRECTS.has(status)) {
          res.resume();
          const loc = res.headers.location;
          return loc ? resolve({ redirect: loc }) : reject(new Error("Redirect without location"));
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return reject(new Error(`Remote server responded ${status}`));
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        if (declared > opts.maxBytes && !opts.truncate) {
          res.destroy();
          return reject(new Error("File is larger than the allowed size"));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.length;
          if (total > opts.maxBytes && opts.truncate) {
            chunks.push(c.subarray(0, c.length - (total - opts.maxBytes)));
            resolve({ data: Buffer.concat(chunks), finalUrl: url.toString(), filename: filenameFrom(res, url) });
            res.destroy();
            req.destroy();
            return;
          }
          if (total > opts.maxBytes) {
            res.destroy();
            req.destroy();
            return reject(new Error("File is larger than the allowed size"));
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ data: Buffer.concat(chunks), finalUrl: url.toString(), filename: filenameFrom(res, url) }));
        res.on("error", reject);
      });
      const timer = setTimeout(() => { req.destroy(new Error("Download timed out")); reject(new Error("Download timed out")); }, remaining);
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end();
    });
    if ("redirect" in result) {
      try {
        url = assertSafeUrl(new URL(result.redirect, url));
      } catch (e) {
        throw e instanceof SsrfError ? new SsrfError(`Redirect refused: ${e.message}`) : e;
      }
      continue;
    }
    return result;
  }
  throw new Error("Too many redirects");
}
