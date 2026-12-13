// HTTP-Hilfen mit Datei-Cache und einfacher Rate-Limitierung pro Host.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config.js";

const cacheDir = path.join(config.dataDir, "cache");
const lastCall = new Map();

export function cacheKey(...parts) {
  return crypto.createHash("sha1").update(parts.join("|")).digest("hex");
}

export function readCache(key, ttlMs = config.cacheTtlDays * 86400000) {
  const f = path.join(cacheDir, key + ".json");
  try {
    const st = fs.statSync(f);
    if (Date.now() - st.mtimeMs > ttlMs) return undefined;
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
}

export function writeCache(key, value) {
  fs.writeFileSync(path.join(cacheDir, key + ".json"), JSON.stringify(value));
}

/** Wartet, sodass pro Host höchstens ein Request alle `minIntervalMs` startet. */
export async function throttle(host, minIntervalMs) {
  const prev = lastCall.get(host) || Promise.resolve(0);
  const next = prev.then(async (t) => {
    const wait = t + minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return Date.now();
  });
  lastCall.set(host, next);
  await next;
}

export async function fetchWithTimeout(url, opts = {}, timeoutMs = 90000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { "User-Agent": config.userAgent, ...(opts.headers || {}) },
    });
  } finally {
    clearTimeout(t);
  }
}
