/**
 * Bluetooth LE transport for Meross devices, for use in the browser
 * (Web Bluetooth: Chrome / Edge / Opera on desktop and Android).
 *
 * Newer Meross devices in pairing mode expose GATT service 0xA00A. Commands
 * are written to characteristic 0xB002 and replies arrive as notifications on
 * 0xB003. Each message is the normal JSON {header, payload} envelope wrapped
 * in a frame:
 *
 *   55 AA | length (u16, big endian) | JSON | CRC32 of JSON (u32, BE) | AA 55
 *
 * Frames longer than one BLE write are split into plain chunks.
 *
 * This file only moves bytes; the messages themselves are built and signed
 * by the setup server with @meross/lib (see src/ble.ts).
 */

export const SERVICE_UUID = 0xa00a;
export const WRITE_UUID = 0xb002;
export const NOTIFY_UUID = 0xb003;

/** Safe write size without knowing the negotiated MTU (BLE default 23 - 3). */
export const CHUNK_SIZE = 20;
/** Pause between chunks so the device can keep up. */
export const CHUNK_DELAY_MS = 30;
export const DEFAULT_TIMEOUT_MS = 15_000;

const START = [0x55, 0xaa];
const END = [0xaa, 0x55];

let crcTable;
export function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of bytes) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Wrap a message (object or JSON string) in a Meross BLE frame. */
export function encodeFrame(message) {
  const json = typeof message === 'string' ? message : JSON.stringify(message);
  const data = new TextEncoder().encode(json);
  if (data.length > 0xffff) throw new Error('Message too large for one frame');

  const frame = new Uint8Array(data.length + 10);
  const view = new DataView(frame.buffer);
  frame.set(START, 0);
  view.setUint16(2, data.length);
  frame.set(data, 4);
  view.setUint32(4 + data.length, crc32(data));
  frame.set(END, data.length + 8);
  return frame;
}

/** Split bytes into BLE-write-sized pieces. */
export function chunk(bytes, size = CHUNK_SIZE) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

/**
 * Reassembles frames from notification chunks. push() returns the decoded
 * JSON text when a frame is complete, otherwise null.
 */
export class FrameDecoder {
  constructor() {
    this.reset();
  }

  reset() {
    this.buffer = new Uint8Array(0);
  }

  push(bytes) {
    const incoming = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const merged = new Uint8Array(this.buffer.length + incoming.length);
    merged.set(this.buffer);
    merged.set(incoming, this.buffer.length);
    this.buffer = merged;

    // Drop anything before a start marker.
    let start = -1;
    for (let i = 0; i + 1 < this.buffer.length; i++) {
      if (this.buffer[i] === START[0] && this.buffer[i + 1] === START[1]) {
        start = i;
        break;
      }
    }
    if (start < 0) {
      // Keep a trailing 0x55 in case the marker is split across chunks.
      this.buffer = this.buffer.slice(this.buffer.length && this.buffer.at(-1) === START[0] ? -1 : this.buffer.length);
      return null;
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
    if (this.buffer.length < 4) return null;

    const view = new DataView(this.buffer.buffer, this.buffer.byteOffset);
    const length = view.getUint16(2);
    const total = length + 10;
    if (this.buffer.length < total) return null;

    const data = this.buffer.slice(4, 4 + length);
    const crc = view.getUint32(4 + length);
    const end = this.buffer.slice(8 + length, total);
    this.buffer = this.buffer.slice(total);

    if (end[0] !== END[0] || end[1] !== END[1]) {
      throw new Error('Bluetooth frame from device is malformed (missing end marker)');
    }
    if (crc32(data) !== crc) {
      throw new Error('Bluetooth frame from device failed its checksum');
    }
    return new TextDecoder().decode(data);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isSupported() {
  return typeof navigator !== 'undefined' && !!navigator.bluetooth;
}

/**
 * One connection to one device. Usage:
 *   const dev = await MerossBle.pick();  // must run from a click handler
 *   const reply = await dev.request(message);
 */
export class MerossBle {
  static async pick() {
    if (!isSupported()) {
      throw new Error('This browser has no Bluetooth support. Use Chrome or Edge, or set up over the device WiFi instead.');
    }
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [SERVICE_UUID] }],
    });
    const ble = new MerossBle(device);
    await ble.connect();
    return ble;
  }

  constructor(device) {
    this.device = device;
    this.decoder = new FrameDecoder();
    this.pending = null;
    this.queue = Promise.resolve();
    this.onDisconnect = null;
    device.addEventListener('gattserverdisconnected', () => {
      if (this.pending) this.pending.reject(new Error('The device closed the Bluetooth connection'));
      this.pending = null;
      if (this.onDisconnect) this.onDisconnect();
    });
  }

  get name() {
    return this.device.name || 'Meross device';
  }

  get connected() {
    return !!this.device.gatt?.connected;
  }

  async connect() {
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE_UUID);
    this.writer = await service.getCharacteristic(WRITE_UUID);
    this.notifier = await service.getCharacteristic(NOTIFY_UUID);
    this.notifier.addEventListener('characteristicvaluechanged', (e) => this.onData(e.target.value));
    await this.notifier.startNotifications();
  }

  disconnect() {
    if (this.connected) this.device.gatt.disconnect();
  }

  onData(dataView) {
    const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
    let text;
    try {
      text = this.decoder.push(bytes);
    } catch (e) {
      this.decoder.reset();
      if (this.pending) this.pending.reject(e);
      this.pending = null;
      return;
    }
    if (text === null || !this.pending) return;

    let reply;
    try {
      reply = JSON.parse(text);
    } catch {
      this.pending.reject(new Error('Device sent a reply that is not JSON'));
      this.pending = null;
      return;
    }
    // Ignore unsolicited pushes; a reply echoes our messageId.
    const id = reply?.header?.messageId;
    if (id && this.pending.messageId && id !== this.pending.messageId) return;
    this.pending.resolve(reply);
    this.pending = null;
  }

  async write(bytes) {
    const c = this.writer;
    const noResponse = c.properties?.writeWithoutResponse && c.writeValueWithoutResponse;
    for (const part of chunk(bytes)) {
      if (noResponse) await c.writeValueWithoutResponse(part);
      else if (c.writeValueWithResponse) await c.writeValueWithResponse(part);
      else await c.writeValue(part);
      await sleep(CHUNK_DELAY_MS);
    }
  }

  /** Send one message and wait for the matching reply. Requests run one at a time. */
  request(message, { timeout = DEFAULT_TIMEOUT_MS, expectReply = true } = {}) {
    const run = async () => {
      if (!this.connected) throw new Error('Bluetooth connection to the device was lost. Click Connect again.');
      this.decoder.reset();
      const reply = expectReply
        ? new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              this.pending = null;
              reject(new Error('The device did not answer over Bluetooth in time'));
            }, timeout);
            this.pending = {
              messageId: message?.header?.messageId,
              resolve: (v) => { clearTimeout(timer); resolve(v); },
              reject: (e) => { clearTimeout(timer); reject(e); },
            };
          })
        : Promise.resolve(null);
      // The reply can fail (e.g. disconnect) while we are still writing.
      reply.catch(() => {});
      try {
        await this.write(encodeFrame(message));
      } catch (e) {
        if (this.pending) this.pending.reject(e);
        this.pending = null;
        throw e;
      }
      return reply;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }
}
