import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserCallSlots, BrowserScreenshotSlots, BrowserTargetQueue } from './browser-target-queue.mjs';

// Chromium's inherited DevTools pipe uses NUL-terminated UTF-8 JSON. No TCP
// listener is created, so other local processes cannot discover a debug port.
export class BrowserPipe {
  constructor(child,{maxBytes=64*1024*1024}={}){
    this.writer=child.stdio[3];this.reader=child.stdio[4];
    this.parts=[];this.bytes=0;this.closed=false;this.maxBytes=maxBytes;
    this.reader.on('data',chunk=>this.receive(chunk));
    this.reader.on('end',()=>this.close());this.reader.on('error',()=>this.close());
    this.writer.on('error',()=>this.close());child.once('exit',()=>this.close());child.once('error',()=>this.close());
  }
  receive(chunk){
    if(this.closed)return;
    let start=0;
    for(;;){
      const end=chunk.indexOf(0,start),part=chunk.subarray(start,end<0?chunk.length:end);
      this.bytes+=part.length;
      if(this.bytes>this.maxBytes){this.close();return;}
      if(part.length)this.parts.push(part);
      if(end<0)return;
      const text=(this.parts.length===1?this.parts[0]:Buffer.concat(this.parts,this.bytes)).toString('utf8');this.parts=[];this.bytes=0;
      if(text)this.onmessage?.(text);
      if(this.closed)return;
      start=end+1;if(start===chunk.length)return;
    }
  }
  send(text){if(this.closed)throw new Error('BROWSER_DISCONNECTED: DevTools pipe closed');this.writer.write(text+'\0','utf8');}
  close(){if(this.closed)return;this.closed=true;this.writer.destroy();this.reader.destroy();this.parts=[];this.bytes=0;this.onclose?.();}
}

export class KeptProfileViews {
  targets = new Map();
  owners = new Map();
  legacyTargets = new Set();
  frames = new Map();
  pending = new Map();
  queue = new BrowserTargetQueue();
  windows = new BrowserTargetQueue();
  screenshots = new BrowserScreenshotSlots();
  calls = new BrowserCallSlots();

  visible(client, targetId) {
    const owner = this.owners.get(targetId);
    if (owner) return owner === client;
    if (this.legacyTargets.has(targetId)) return !client.workspace;
    const info = this.targets.get(targetId);
    if (info?.url?.startsWith('about:blank#wcu-create-')) return false;
    if (this.pending.size && info?.type === 'page' && (!info.url || info.url === 'about:blank')) return false;
    if (info?.type === 'iframe') {
      const frame = this.frames.get(info.parentFrameId);
      return frame ? frame.client === client || (!client.workspace && !frame.client.workspace) : !client.workspace;
    }
    return !client.workspace;
  }

  note(info) {
    this.targets.set(info.targetId, info);
    const scope = this.owners.get(info.openerId) ?? this.frames.get(info.openerFrameId)?.client;
    if (scope?.workspace) this.owners.set(info.targetId, scope);
  }

  forget(targetId) {
    this.targets.delete(targetId);
    this.owners.delete(targetId);
    this.legacyTargets.delete(targetId);
    for (const [frame, entry] of this.frames) if (entry.targetId === targetId) this.frames.delete(frame);
  }

  reserve(client, total, perWorkspace) {
    const owned = [...this.owners.values()];
    if (owned.length + [...this.pending.values()].reduce((sum, count) => sum + count, 0) >= total ||
        owned.filter(owner => owner === client).length + (this.pending.get(client) ?? 0) >= perWorkspace) return null;
    this.pending.set(client, (this.pending.get(client) ?? 0) + 1);
    return targetId => {
      const count = this.pending.get(client);
      if (count > 1) this.pending.set(client, count - 1);
      else this.pending.delete(client);
      if (targetId) this.owners.set(targetId, client);
    };
  }
}

const validGuid = guid => typeof guid === 'string' && /^[a-z0-9-]{1,80}$/i.test(guid);

export function safeDownloadName(name, guid) {
  let cleaned = String(name ?? '').split(/[\\/]/).at(-1).replace(/[<>:"|?*\x00-\x1f\x7f]/g, '_').replace(/[ .]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download-' + guid;
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(cleaned)) cleaned = '_' + cleaned;
  return [...cleaned].slice(0, 96).join('').replace(/[ .]+$/g, '') || 'download-' + guid;
}

// The profile host controls Chromium's one shared download preference. A
// completion is journaled before linking into the destination. link() fails
// on an existing name on the same volume, so it never overwrites user files.
export class KeptProfileDownloads {
  jobs = new Map();
  named = new Set();
  mode = 'allow';
  defaultBehavior = null;
  transitions = Promise.resolve();

  constructor({ stage, defaultDirectory, send, notify, now = Date.now }) {
    this.stage = stage;
    this.defaultDirectory = defaultDirectory;
    this.send = send;
    this.notify = notify;
    this.now = now;
  }

  recover() {
    mkdirSync(this.stage, { recursive: true });
    for (const name of readdirSync(this.stage)) {
      if (!name.endsWith('.json')) continue;
      const guid = name.slice(0, -5);
      if (!validGuid(guid)) continue;
      try {
        const record = JSON.parse(readFileSync(path.join(this.stage, name), 'utf8'));
        if (record.guid !== guid) continue;
        this.jobs.set(guid, record);
        if (record.state === 'completed') this.complete(record);
        else if (this.now() - record.progressAt >= 1800000) this.discard(record);
      } catch { }
    }
  }

  registration(client, present) {
    if (present) this.named.add(client);
    else this.named.delete(client);
    return this.switchMode();
  }

  setDefault(params) {
    this.defaultBehavior = params;
    if (this.mode !== 'staged' && !this.named.size) return this.send('Browser.setDownloadBehavior', params);
    return this.switchMode();
  }

  switchMode() {
    const pending = this.transitions.then(async () => {
      if (this.named.size && this.mode !== 'staged') {
        mkdirSync(this.stage, { recursive: true });
        try {
          await this.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.stage, eventsEnabled: true });
          this.mode = 'staged';
        } catch {
          this.mode = 'allow';
        }
      } else if (!this.named.size && ![...this.jobs.values()].some(job => job.mode === 'staged') && this.mode === 'staged') {
        await this.send('Browser.setDownloadBehavior', this.defaultBehavior ??
          { behavior: 'allow', downloadPath: this.defaultDirectory, eventsEnabled: true });
        this.mode = 'allow';
      }
    });
    this.transitions = pending.catch(() => {});
    return pending;
  }

  save(record) {
    if (record.mode !== 'staged') return;
    const { client, timer, begin, ...durable } = record;
    const file = path.join(this.stage, record.guid + '.json');
    const pending = path.join(this.stage, randomUUID() + '.pending');
    writeFileSync(pending, JSON.stringify(durable));
    renameSync(pending, file);
  }

  begin(params, frame) {
    if (!validGuid(params.guid) || this.jobs.has(params.guid)) return;
    const record = {
      guid: params.guid, state: 'inProgress', mode: this.mode, progressAt: this.now(), bytes: 0,
      filename: safeDownloadName(params.suggestedFilename, params.guid), begin: params,
      originalDirectory: this.defaultBehavior?.downloadPath ?? this.defaultDirectory,
    };
    this.jobs.set(record.guid, record);
    if (frame) this.bind(record, frame);
    else this.save(record);
  }

  bind(record, frame) {
    if (record.client) return;
    record.client = frame.client;
    record.document = frame.document;
    record.directory = frame.client.workspace?.downloads;
    record.maxIdle = frame.client.workspace?.pinIdleMs;
    this.save(record);
    if (record.begin) this.notify(frame.client, 'Browser.downloadWillBegin', record.begin);
    if (record.state === 'completed') this.complete(record);
  }

  registerFrame(frameId, frame) {
    for (const record of this.jobs.values()) {
      if (!record.client && record.begin?.frameId === frameId) this.bind(record, frame);
    }
  }

  progress(params) {
    const record = this.jobs.get(params.guid);
    if (!record) return false;
    if (params.receivedBytes > record.bytes) {
      record.bytes = params.receivedBytes;
      record.progressAt = this.now();
    }
    record.state = params.state;
    this.save(record);
    if (params.state === 'completed' && record.mode === 'staged') {
      if (record.client) this.complete(record);
      else record.timer ??= setTimeout(() => this.complete(record), 750).unref();
    } else {
      if (record.client) this.notify(record.client, 'Browser.downloadProgress', params);
      if (params.state !== 'inProgress') this.discard(record);
    }
    return true;
  }

  complete(record) {
    if (!this.jobs.has(record.guid)) return;
    const source = path.join(this.stage, record.guid);
    const directory = record.directory ?? record.originalDirectory ?? this.defaultDirectory;
    const extension = path.extname(record.filename);
    const stem = record.filename.slice(0, record.filename.length - extension.length);
    try {
      mkdirSync(directory, { recursive: true });
      for (let index = 0; index < 10000; index++) {
        const destination = path.join(directory, index ? `${stem} (${index})${extension}` : record.filename);
        if (record.linked && record.destination && existsSync(record.destination) && !existsSync(source)) break;
        record.destination = destination;
        this.save(record);
        try { linkSync(source, destination); break; }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const staged = statSync(source, { bigint: true }), output = statSync(destination, { bigint: true });
          if (staged.ino === output.ino && staged.dev === output.dev) break;
          if (index === 9999) throw error;
        }
      }
      record.linked = true;
      this.save(record);
      if (record.client) this.notify(record.client, 'Browser.downloadProgress',
        { guid: record.guid, state: 'completed', receivedBytes: record.bytes, filePath: record.destination });
      this.discard(record);
    } catch {
      // Keep the confirmed completion for a later retry or host restart.
    }
  }

  discard(record) {
    clearTimeout(record.timer);
    if (record.mode === 'staged') {
      for (const suffix of ['', '.crdownload', '.json']) {
        try { unlinkSync(path.join(this.stage, record.guid + suffix)); } catch { }
      }
    }
    this.jobs.delete(record.guid);
    void this.switchMode().catch(() => {});
  }

  async cancelClient(client) {
    await Promise.allSettled([...this.jobs.values()].filter(record => record.client === client && record.state === 'inProgress').map(async record => {
      await this.send('Browser.cancelDownload', { guid: record.guid });
      this.discard(record);
    }));
    await this.registration(client, false);
  }

  sweep(maxIdle) {
    for (const record of this.jobs.values()) {
      if (record.state === 'completed') this.complete(record);
      else if (this.now() - record.progressAt >= (record.maxIdle ?? maxIdle)) {
        void this.send('Browser.cancelDownload', { guid: record.guid }).then(() => this.discard(record), () => {});
      }
    }
  }
}
