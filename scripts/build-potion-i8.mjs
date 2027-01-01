#!/usr/bin/env bun
// Builds data/potion-base-8m-i8.bin from minishlab/potion-base-8M (MIT).
// Usage:
//   bun scripts/build-potion-i8.mjs [--src-dir <dir>] [--out data/potion-base-8m-i8.bin]
// If --src-dir is omitted (or missing files), downloads model.safetensors and
// tokenizer.json from Hugging Face (minishlab/potion-base-8M).
//
// Binary format (RBEM v1, little-endian, rows sorted by token UTF-8 bytes):
//   [0..4]   magic "RBEM"
//   [4..8]   version: u32 = 1
//   [8..12]  vocab_size (V): u32
//   [12..16] dims (D): u32
//   [16..20] token_blob_len (B): u32
//   next (V + 1) * 4 bytes: token_offsets[0..=V] (u32 LE into token_blob)
//   next B bytes:           token_blob (concatenated UTF-8 tokens, strictly sorted)
//   next V * 4 bytes:       scales_e9[0..V] (u32 LE, real_scale = scales_e9[r] / 1e9)
//   next V * D bytes:       weights[0..V*D] (signed int8, two's complement)

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const getArg = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const srcDir = getArg("--src-dir", "/tmp/opencode/emb-bench");
const outPath = getArg("--out", "data/potion-base-8m-i8.bin");
const HF = "https://huggingface.co/minishlab/potion-base-8M/resolve/main";

fs.mkdirSync(srcDir, { recursive: true });
for (const name of ["model.safetensors", "tokenizer.json"]) {
  const p = path.join(srcDir, name);
  if (!fs.existsSync(p)) {
    console.log(`Downloading ${name}...`);
    const res = await fetch(`${HF}/${name}`);
    if (!res.ok) throw new Error(`Failed to fetch ${name}: ${res.status}`);
    fs.writeFileSync(p, Buffer.from(await res.arrayBuffer()));
  }
}

const stBuf = fs.readFileSync(path.join(srcDir, "model.safetensors"));
const hdrLen = Number(stBuf.readBigUInt64LE(0));
const hdr = JSON.parse(stBuf.subarray(8, 8 + hdrLen).toString("utf8"));
const [origV, D] = hdr.embeddings.shape;
const dataStart = 8 + hdrLen + hdr.embeddings.data_offsets[0];
const f32 = new Float32Array(stBuf.buffer, stBuf.byteOffset + dataStart, origV * D);

const tokJson = JSON.parse(fs.readFileSync(path.join(srcDir, "tokenizer.json"), "utf8"));
const special = new Set(["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]);
const entries = [];
for (const [tok, id] of Object.entries(tokJson.model.vocab)) {
  if (special.has(tok)) continue;
  if (id < 0 || id >= origV) continue;
  entries.push({ tok, bytes: Buffer.from(tok, "utf8"), id });
}
entries.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
for (let i = 1; i < entries.length; i++) {
  if (Buffer.compare(entries[i - 1].bytes, entries[i].bytes) >= 0) {
    throw new Error(`Duplicate/unsorted token at ${i}: ${entries[i].tok}`);
  }
}

const V = entries.length;
let blobLen = 0;
for (const e of entries) blobLen += e.bytes.length;

const totalBytes = 20 + (V + 1) * 4 + blobLen + V * 4 + V * D;
const out = Buffer.allocUnsafe(totalBytes);
let pos = 0;
out.write("RBEM", pos, "ascii"); pos += 4;
out.writeUInt32LE(1, pos); pos += 4;
out.writeUInt32LE(V, pos); pos += 4;
out.writeUInt32LE(D, pos); pos += 4;
out.writeUInt32LE(blobLen, pos); pos += 4;

let off = 0;
for (let i = 0; i < V; i++) {
  out.writeUInt32LE(off, pos); pos += 4;
  off += entries[i].bytes.length;
}
out.writeUInt32LE(off, pos); pos += 4;

for (let i = 0; i < V; i++) {
  entries[i].bytes.copy(out, pos);
  pos += entries[i].bytes.length;
}

const scalesPos = pos;
const weightsPos = pos + V * 4;
let minScale = Infinity, maxScale = 0;
for (let i = 0; i < V; i++) {
  const srcOff = entries[i].id * D;
  let mx = 0;
  for (let d = 0; d < D; d++) {
    const a = Math.abs(f32[srcOff + d]);
    if (a > mx) mx = a;
  }
  const sc = mx > 0 ? mx / 127 : 0;
  if (sc > 0 && sc < minScale) minScale = sc;
  if (sc > maxScale) maxScale = sc;
  const scE9 = Math.round(sc * 1e9);
  if (scE9 > 0xffffffff) throw new Error(`Scale overflow at row ${i}: ${sc}`);
  out.writeUInt32LE(scE9, scalesPos + i * 4);
  const dstOff = weightsPos + i * D;
  for (let d = 0; d < D; d++) {
    const q = sc > 0 ? Math.max(-127, Math.min(127, Math.round(f32[srcOff + d] / sc))) : 0;
    out.writeInt8(q, dstOff + d);
  }
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, out);
console.log(JSON.stringify({ outPath, V, D, blobLen, totalBytes, minScale, maxScale }));
