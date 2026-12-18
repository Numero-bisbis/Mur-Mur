// Second brain inputs beyond photos and PDFs: links (Google Docs, Sheets, Slides, Drive files, any web page),
// Word documents, web pages, emails and other text files. Everything is turned into something Claude can read.
import zlib from "node:zlib";
import dns from "node:dns/promises";
import net from "node:net";
import { httpError } from "./_lib.js";

export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAX_PAGE = 3_200_000;

// ---- Word (.docx): a zip file; the text is in word/document.xml.
function unzipEntry(buf, want) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66_000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    if (name === want) {
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
      const data = buf.subarray(start, start + csize);
      return method === 0 ? data : method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: 20_000_000 }) : null;
    }
    p += 46 + nlen + xlen + clen;
  }
  return null;
}
const unent = (s) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");
export function docxText(buf) {
  const xml = unzipEntry(buf, "word/document.xml");
  if (!xml) throw httpError(415, "That Word file couldn't be opened. Try saving it as PDF.");
  return unent(xml.toString("utf8").replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n").replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, "")).replace(/\n{3,}/g, "\n\n").trim();
}

export function htmlText(html) {
  const title = unent((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "").trim()).slice(0, 120);
  let t = html.replace(/<(script|style|noscript|svg|head|nav|footer)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|section|article|blockquote)>/gi, "\n").replace(/<li[^>]*>/gi, "• ").replace(/<[^>]+>/g, "");
  t = unent(t).split("\n").map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title, text: t };
}
export const rtfText = (s) => s.replace(/\\par[d]?/g, "\n").replace(/\{\\\*[^}]*\}/g, "").replace(/\\'([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\[a-z]+-?\d* ?/gi, "").replace(/[{}]/g, "").trim();

// Turns any accepted file into {type, data} that Claude reads (image, pdf or plain text).
export function readable(type, buf, name = "") {
  if (/^image\//.test(type) || type === "application/pdf") return { type, buf };
  let text;
  if (type === DOCX) text = docxText(buf);
  else if (type === "text/html") { const h = htmlText(buf.toString("utf8")); text = (h.title ? h.title + "\n\n" : "") + h.text; }
  else if (/rtf/.test(type)) text = rtfText(buf.toString("utf8"));
  else text = buf.toString("utf8");
  if (!text.trim()) throw httpError(422, `${name || "That file"} has no text Murmur can read.`);
  return { type: "text/plain", buf: Buffer.from(text.slice(0, 200_000)) };
}

// ---- links
export function driveIdFromUrl(u) {
  if (!/(^|\.)google\.com$/.test(u.hostname)) return null;
  if (!/^(docs|drive|sheets|slides)\.google\.com$/.test(u.hostname)) return null;
  const m = /\/d\/([A-Za-z0-9_-]{10,100})/.exec(u.pathname) || /^([A-Za-z0-9_-]{10,100})$/.exec(u.searchParams.get("id") || "");
  return m ? m[1] : null;
}

const privateIp = (ip) => {
  if (net.isIPv4(ip)) { const [a, b] = ip.split(".").map(Number); return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  const l = ip.toLowerCase(); return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("::ffff:");
};
export function parseLink(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { throw httpError(400, "That doesn't look like a link."); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw httpError(400, "Only web links (https://…) can be saved.");
  if (u.username || u.password || (u.port && !["80", "443"].includes(u.port))) throw httpError(400, "That link can't be saved.");
  return u;
}

// A public web page or file. Only public addresses; follows up to 3 redirects, checking each.
export async function fetchPage(u) {
  for (let hop = 0; hop < 4; hop++) {
    if (/^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) throw httpError(400, "That link can't be saved.");
    const ips = await dns.lookup(u.hostname, { all: true }).catch(() => []);
    if (!ips.length) throw httpError(400, "That website couldn't be found.");
    if (ips.some((x) => privateIp(x.address))) throw httpError(400, "That link can't be saved.");
    const r = await fetch(u, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 (compatible; MurmurBot/1.0)", Accept: "text/html,application/pdf,image/*,text/plain;q=0.9,*/*;q=0.5" }, signal: AbortSignal.timeout(12_000) })
      .catch(() => { throw httpError(502, "That page didn't load. Check the link, or save it as a PDF instead."); });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { u = parseLink(new URL(r.headers.get("location"), u).href); continue; }
    if (r.status === 401 || r.status === 403) throw httpError(422, "That page needs a sign-in, so Murmur can't read it. Save it as a PDF or paste the text as a note.");
    if (!r.ok) throw httpError(422, `That page answered ${r.status}. Check the link.`);
    const type = (r.headers.get("content-type") || "text/html").split(";")[0].trim().toLowerCase();
    const len = Number(r.headers.get("content-length") || 0);
    if (len > MAX_PAGE) throw httpError(413, "That file is too big to save (max about 3 MB).");
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_PAGE) throw httpError(413, "That file is too big to save (max about 3 MB).");
    const file = decodeURIComponent(u.pathname.split("/").pop() || "") || u.hostname;
    return { type, buf, name: file.slice(0, 120), url: u.href };
  }
  throw httpError(422, "That link redirects too many times.");
}
