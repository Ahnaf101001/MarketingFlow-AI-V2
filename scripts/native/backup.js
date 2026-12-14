#!/usr/bin/env node
// Backups for the native runtime (no Docker, so no mongodump and no backup container; SRS NFR-SCALE-04).
//   node scripts/native/backup.js due      a backup now if the newest one is older than a day (supervisor.ps1, each minute)
//   node scripts/native/backup.js now      one backup now, then it is verified
//   node scripts/native/backup.js verify [file]   the newest (or this) backup is decrypted, read and counted
//   node scripts/native/backup.js restore <file> <database> --yes   into a NEW database (never over a live one)
// What is saved (in BACKUP_DIR, from .env.native):
//   db-<ts>.ejson.gz[.enc]    every collection of the database, one Extended-JSON line per document, gzip
//   files-<ts>.tar.gz[.enc]   the uploads folder (Windows tar)
// BACKUP_PASSPHRASE set = AES-256-CBC with PBKDF2, the format of `openssl enc -aes-256-cbc -pbkdf2 -salt` (the Docker
// backups), so `openssl enc -d -aes-256-cbc -pbkdf2 -pass env:BACKUP_PASSPHRASE -in <file>` also opens them.
// The result goes to settings {_id:"backup"}: the Super Admin health page and its alerts read it.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { spawn } = require("child_process");
const readline = require("readline");

const ROOT = path.join(__dirname, "..", "..");
process.chdir(ROOT);
process.env.MF_ENV_FILE ||= ".env.native";
require("../../src/config");
const { connectDB } = require("../../src/db");
const mongoose = require("mongoose");
const { EJSON } = require("bson");

const DIR = path.resolve(ROOT, process.env.BACKUP_DIR || "./backups");
const KEEP = Number(process.env.BACKUP_KEEP_DAYS) || 14;
const PASS = process.env.BACKUP_PASSPHRASE || "";
const UPLOADS = process.env.UPLOADS_DIR ? path.resolve(ROOT, process.env.UPLOADS_DIR) : path.join(ROOT, "uploads");
const LOCK = path.join(DIR, ".backup.lock");
const say = (msg) => console.log(JSON.stringify({ time: new Date().toISOString(), service: "backup", tenantId: "platform", msg }));

// openssl enc -aes-256-cbc -pbkdf2 (-iter 10000, sha256): "Salted__" + 8-byte salt + data; key and iv from PBKDF2
const keyIv = (salt) => { const k = crypto.pbkdf2Sync(PASS, salt, 10000, 48, "sha256"); return [k.subarray(0, 32), k.subarray(32)]; };
function encryptor() {
  const salt = crypto.randomBytes(8), [key, iv] = keyIv(salt), c = crypto.createCipheriv("aes-256-cbc", key, iv);
  c.push(Buffer.concat([Buffer.from("Salted__"), salt]));
  return c;
}
async function decryptedStream(file) {
  const fd = await fs.promises.open(file, "r"), head = Buffer.alloc(16);
  await fd.read(head, 0, 16, 0); await fd.close();
  if (head.subarray(0, 8).toString() !== "Salted__") throw new Error("not an openssl-encrypted file");
  const [key, iv] = keyIv(head.subarray(8, 16));
  return fs.createReadStream(file, { start: 16 }).pipe(crypto.createDecipheriv("aes-256-cbc", key, iv));
}
const open = async (file) => { const raw = file.endsWith(".enc") ? await decryptedStream(file) : fs.createReadStream(file); return raw.pipe(zlib.createGunzip()); };
const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const newest = () => fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => /^db-.*\.(ejson\.gz|archive\.gz)(\.enc)?$/.test(f)).map((f) => ({ f, t: fs.statSync(path.join(DIR, f)).mtimeMs })).sort((a, b) => b.t - a.t)[0] : null;

async function report(ok, file, bytes, note) {
  await mongoose.connection.db.collection("settings").updateOne({ _id: "backup" }, { $set: { value: { at: new Date(), ok, file, bytes, note, runtime: "native" } } }, { upsert: true });
}

async function backupDb(file) {
  const db = mongoose.connection.db, counts = {};
  const gz = zlib.createGzip({ level: 6 }), sink = fs.createWriteStream(file + ".part");
  const done = PASS ? pipeline(gz, encryptor(), sink) : pipeline(gz, sink);
  const write = (s) => (gz.write(s) ? null : new Promise((r) => gz.once("drain", r)));
  const cols = (await db.listCollections({ type: "collection" }).toArray()).map((c) => c.name).filter((n) => !n.startsWith("system.")).sort();
  await write(JSON.stringify({ $backup: { database: db.databaseName, at: new Date().toISOString(), collections: cols } }) + "\n");
  for (const name of cols) {
    let n = 0;
    for await (const doc of db.collection(name).find({}, { batchSize: 500 })) { await write(JSON.stringify({ c: name, d: EJSON.serialize(doc, { relaxed: false }) }) + "\n"); n++; }
    counts[name] = n;
  }
  await write(JSON.stringify({ $end: counts }) + "\n");
  gz.end(); await done;
  fs.renameSync(file + ".part", file); // under another name first: a backup that was cut off never looks like a good one
  return counts;
}

async function backupFiles(file) {
  if (!fs.existsSync(UPLOADS)) return 0;
  const tar = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-czf", "-", "-C", UPLOADS, "."], { stdio: ["ignore", "pipe", "ignore"] });
  const sink = fs.createWriteStream(file + ".part");
  await (PASS ? pipeline(tar.stdout, encryptor(), sink) : pipeline(tar.stdout, sink));
  fs.renameSync(file + ".part", file);
  return fs.statSync(file).size;
}

async function verify(file) {
  const f = path.join(DIR, path.basename(file || newest()?.f || ""));
  if (!fs.existsSync(f) || !/\.ejson\.gz/.test(f)) throw new Error("no native backup to verify");
  const seen = {}; let head = null, end = null;
  for await (const line of readline.createInterface({ input: await open(f), crlfDelay: Infinity })) {
    if (!line) continue;
    const o = JSON.parse(line);
    if (o.$backup) head = o.$backup; else if (o.$end) end = o.$end; else { EJSON.deserialize(o.d); seen[o.c] = (seen[o.c] || 0) + 1; }
  }
  if (!head || !end) throw new Error("the backup is cut off (no start or end line)");
  const wrong = Object.keys(end).filter((c) => (seen[c] || 0) !== end[c]);
  if (wrong.length) throw new Error(`counts differ in ${wrong.join(", ")}`);
  const docs = Object.values(seen).reduce((a, b) => a + b, 0);
  say(`verified ${path.basename(f)}: ${Object.keys(end).length} collections, ${docs} documents`);
  return { file: path.basename(f), collections: Object.keys(end).length, documents: docs };
}

async function restore(file, target) {
  if (!process.argv.includes("--yes")) throw new Error("restore writes a whole database: add --yes");
  const live = mongoose.connection.db.databaseName;
  if (!target || target === live) throw new Error(`restore into a NEW database name, never the live one (${live})`);
  const db = mongoose.connection.client.db(target);
  if ((await db.listCollections().toArray()).length) throw new Error(`database ${target} is not empty`);
  let batch = [], cur = null, n = 0;
  const flush = async () => { if (batch.length) { await db.collection(cur).insertMany(batch, { ordered: false }); n += batch.length; batch = []; } };
  for await (const line of readline.createInterface({ input: await open(path.resolve(DIR, file)), crlfDelay: Infinity })) {
    if (!line) continue;
    const o = JSON.parse(line);
    if (!o.c) continue;
    if (o.c !== cur || batch.length >= 500) { await flush(); cur = o.c; }
    batch.push(EJSON.deserialize(o.d, { relaxed: false }));
  }
  await flush();
  say(`restored ${n} documents into ${target} (indexes are made by the app at its next start against that database)`);
}

async function backup() {
  fs.mkdirSync(DIR, { recursive: true });
  if (fs.existsSync(LOCK) && Date.now() - fs.statSync(LOCK).mtimeMs < 3 * 3600e3) { say("a backup is already running"); return; }
  fs.writeFileSync(LOCK, String(process.pid));
  try {
    const ts = stamp(), end = PASS ? ".enc" : "";
    const dbFile = path.join(DIR, `db-${ts}.ejson.gz${end}`), filesFile = path.join(DIR, `files-${ts}.tar.gz${end}`);
    try {
      await backupDb(dbFile);
    } catch (e) {
      fs.rmSync(dbFile + ".part", { force: true });
      await report(false, "", 0, "database: " + e.message).catch(() => {});
      throw e;
    }
    await backupFiles(filesFile).catch((e) => { fs.rmSync(filesFile + ".part", { force: true }); say("files backup failed: " + e.message); });
    const v = await verify(dbFile);
    const bytes = [dbFile, filesFile].filter(fs.existsSync).reduce((a, f) => a + fs.statSync(f).size, 0);
    for (const f of fs.readdirSync(DIR)) if (/^(db|files)-/.test(f) && Date.now() - fs.statSync(path.join(DIR, f)).mtimeMs > KEEP * 86400e3) fs.rmSync(path.join(DIR, f));
    await report(true, path.basename(dbFile), bytes, `${v.collections} collections, ${v.documents} documents, verified`);
    say(`backup ${path.basename(dbFile)} ${bytes} bytes`);
  } finally { fs.rmSync(LOCK, { force: true }); }
}

(async () => {
  const [cmd = "due", a, b] = process.argv.slice(2).filter((x) => x !== "--yes");
  if (cmd === "due") { const n = newest(); if (n && Date.now() - n.t < 24 * 3600e3) return; }
  await connectDB();
  if (cmd === "due" || cmd === "now") await backup();
  else if (cmd === "verify") await verify(a);
  else if (cmd === "restore") await restore(a, b);
  else throw new Error("use: due | now | verify [file] | restore <file> <database> --yes");
})().then(() => process.exit(0), (e) => { say("backup error: " + e.message); process.exit(1); });
