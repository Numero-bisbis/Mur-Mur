// Shared helpers for the habit "ingest" connection used by outside apps (Gym Bro, a language app, Apple Shortcuts).
import crypto from "node:crypto";
export const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
export const newToken = () => "mm_" + crypto.randomBytes(24).toString("base64url");
export const okKey = (k) => typeof k === "string" && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(k);
export const okDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d + "T00:00:00Z"));
