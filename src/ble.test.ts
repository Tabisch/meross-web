import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash, createDecipheriv } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { buildBleMessage } from './ble.js';
import { createApp } from './server.js';
import {
  FrameDecoder,
  MerossBle,
  chunk,
  crc32,
  encodeFrame,
} from '../public/ble.js';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

const hardware = {
  type: 'mss305',
  uuid: '2101234567890abcdef0123456789abc',
  macAddress: '48:e1:e9:aa:bb:cc',
};

// ---- frame codec (public/ble.js) ----

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('encodeFrame produces 55aa | len | json | crc32 | aa55', () => {
  const json = '{"a":1}';
  const frame = encodeFrame(json);
  const data = Buffer.from(json);
  assert.equal(frame.length, data.length + 10);
  assert.deepEqual([...frame.slice(0, 2)], [0x55, 0xaa]);
  assert.equal((frame[2] << 8) | frame[3], data.length);
  assert.equal(Buffer.from(frame.slice(4, 4 + data.length)).toString(), json);
  const crc = Buffer.from(frame.slice(4 + data.length, 8 + data.length)).readUInt32BE();
  assert.equal(crc, crc32(data));
  assert.deepEqual([...frame.slice(-2)], [0xaa, 0x55]);
});

test('FrameDecoder reassembles a frame split into 20-byte chunks', () => {
  const message = { header: { namespace: 'Appliance.System.All' }, payload: { x: 'y'.repeat(300) } };
  const decoder = new FrameDecoder();
  const parts = chunk(encodeFrame(message), 20);
  assert.ok(parts.length > 10);
  const results = parts.map((p) => decoder.push(p));
  assert.deepEqual(results.slice(0, -1), Array(parts.length - 1).fill(null));
  assert.deepEqual(JSON.parse(results.at(-1)!), message);
});

test('FrameDecoder skips leading noise and handles two frames in one chunk', () => {
  const a = encodeFrame('{"n":1}');
  const b = encodeFrame('{"n":2}');
  const decoder = new FrameDecoder();
  const joined = new Uint8Array([0x01, 0x02, ...a, ...b]);
  assert.equal(decoder.push(joined), '{"n":1}');
  assert.equal(decoder.push([]), '{"n":2}');
});

test('FrameDecoder rejects a corrupted frame', () => {
  const frame = encodeFrame('{"n":1}');
  frame[6] ^= 0xff;
  assert.throws(() => new FrameDecoder().push(frame), /checksum/);
});

// ---- MerossBle against a fake Web Bluetooth device ----

function fakeDevice(respond: (msg: any) => any) {
  const listeners: Record<string, Function[]> = {};
  const written: Uint8Array[] = [];
  const decoder = new FrameDecoder();
  let notify: Function = () => {};
  const notifier = {
    addEventListener: (_: string, fn: Function) => (notify = fn),
    startNotifications: async () => {},
  };
  const writer = {
    properties: { writeWithoutResponse: true },
    writeValueWithoutResponse: async (bytes: Uint8Array) => {
      written.push(bytes);
      const text = decoder.push(bytes);
      if (text === null) return;
      const reply = respond(JSON.parse(text));
      if (!reply) return;
      setTimeout(() => {
        for (const part of chunk(encodeFrame(reply), 20)) {
          notify({ target: { value: new DataView(part.buffer, part.byteOffset, part.byteLength) } });
        }
      }, 1);
    },
  };
  const device = {
    name: 'Meross_SW_test',
    gatt: {
      connected: false,
      async connect() {
        this.connected = true;
        return { getPrimaryService: async () => ({ getCharacteristic: async (u: number) => (u === 0xb002 ? writer : notifier) }) };
      },
      disconnect() {
        this.connected = false;
        (listeners.gattserverdisconnected ?? []).forEach((fn) => fn());
      },
    },
    addEventListener: (ev: string, fn: Function) => (listeners[ev] ??= []).push(fn),
  };
  return { device, written };
}

test('MerossBle sends a chunked request and resolves with the matching reply', async () => {
  const { device, written } = fakeDevice((msg) => ({
    header: { ...msg.header, method: 'GETACK' },
    payload: { all: { system: { hardware } } },
  }));
  const ble = new MerossBle(device);
  await ble.connect();
  const message = (await buildBleMessage({ step: 'info' })).message;
  const reply = await ble.request(message);
  assert.equal(reply.header.messageId, message.header.messageId);
  assert.equal(reply.payload.all.system.hardware.uuid, hardware.uuid);
  assert.ok(written.every((w) => w.length <= 20));
});

test('MerossBle rejects when the device disconnects mid-request', async () => {
  const { device } = fakeDevice(() => {
    setTimeout(() => device.gatt.disconnect(), 1);
    return null;
  });
  const ble = new MerossBle(device);
  await ble.connect();
  await assert.rejects(ble.request({ header: { messageId: 'x' } }), /closed the Bluetooth connection/);
});

// ---- message building (src/ble.ts) ----

test('info step builds a signed Appliance.System.All GET', async () => {
  const { message } = await buildBleMessage({ step: 'info', userId: 7, key: 'secret' });
  const { header } = message;
  assert.equal(header.namespace, 'Appliance.System.All');
  assert.equal(header.method, 'GET');
  assert.equal(header.sign, md5(`${header.messageId}secret${header.timestamp}`));
});

test('wifiList and time steps use the expected namespaces', async () => {
  const list = await buildBleMessage({ step: 'wifiList' });
  assert.equal(list.message.header.namespace, 'Appliance.Config.WifiList');
  const time = await buildBleMessage({ step: 'time', timezone: 'Europe/Berlin' });
  assert.equal(time.message.header.namespace, 'Appliance.System.Time');
  assert.equal(time.message.payload.time.timezone, 'Europe/Berlin');
});

test('mqtt step builds Appliance.Config.Key and returns the broker login', async () => {
  const r = await buildBleMessage({
    step: 'mqtt',
    mqtt: ['192.168.1.10:1883', 'backup.local'],
    userId: 42,
    key: 'k3y',
    hardware,
  });
  assert.equal(r.message.header.namespace, 'Appliance.Config.Key');
  assert.deepEqual(r.message.payload.key.gateway, {
    host: '192.168.1.10',
    port: 1883,
    secondHost: 'backup.local',
    secondPort: 8883,
    redirect: 1,
  });
  assert.equal(r.message.payload.key.userId, '42');
  assert.equal(r.brokerLogin?.username, hardware.macAddress);
  assert.equal(r.brokerLogin?.password, `42_${md5(hardware.macAddress + 'k3y')}`);
  assert.equal(r.brokerLogin?.deviceKey, 'k3y');
  assert.equal(r.topics?.publish, `/appliance/${hardware.uuid}/publish`);
});

test('wifi step builds Appliance.Config.WifiX with an encrypted password', async () => {
  const r = await buildBleMessage({
    step: 'wifi',
    wifi: { ssid: 'Home', password: 'hunter2hunter2', bssid: '22:22:22:22:22:22', channel: 6, encryption: 6, cipher: 3 },
    hardware,
  });
  const { header, payload } = r.message;
  assert.equal(header.namespace, 'Appliance.Config.WifiX');
  assert.equal(Buffer.from(payload.wifi.ssid, 'base64').toString(), 'Home');
  assert.equal(payload.wifi.channel, 6);

  const key = Buffer.from(md5(hardware.type + hardware.uuid + hardware.macAddress), 'utf-8');
  const decipher = createDecipheriv('aes-256-cbc', key, Buffer.from('0000000000000000'));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(Buffer.from(payload.wifi.password, 'base64')), decipher.final()]);
  assert.equal(plain.toString().replace(/\0+$/, ''), 'hunter2hunter2');
});

test('wifi step supports open networks without a password', async () => {
  const r = await buildBleMessage({ step: 'wifi', wifi: { ssid: 'Cafe', encryption: 0, cipher: 0 }, hardware });
  assert.equal(r.message.header.namespace, 'Appliance.Config.WifiX');
  assert.equal(r.message.payload.wifi.password, undefined);
});

test('mqtt and wifi steps need the device hardware details', async () => {
  await assert.rejects(buildBleMessage({ step: 'mqtt', mqtt: ['mqtt.local'] }), /Connect to the device/);
  await assert.rejects(buildBleMessage({ step: 'wifi', wifi: { ssid: 'x', password: '12345678' } }), /Connect to the device/);
});

test('invalid input is rejected', async () => {
  await assert.rejects(buildBleMessage({ step: 'nope' as any }), /Unknown Bluetooth step/);
  await assert.rejects(buildBleMessage({ step: 'wifi', wifi: { ssid: 'x', password: 'short' }, hardware }), /8 and 64/);
});

// ---- HTTP routes ----

test('server serves ble.js and builds messages at /api/ble/build', async () => {
  const app = createApp();
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://localhost:${(app.address() as AddressInfo).port}`;
  try {
    const js = await fetch(`${base}/ble.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
    assert.match(await js.text(), /export class MerossBle/);

    const ok = await fetch(`${base}/api/ble/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step: 'mqtt', mqtt: ['10.0.0.2'], userId: '1', key: 'abc', hardware }),
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.message.header.namespace, 'Appliance.Config.Key');
    assert.equal(body.brokerLogin.username, hardware.macAddress);

    const bad = await fetch(`${base}/api/ble/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step: 'wifi', wifi: { ssid: 'x' } }),
    });
    assert.equal(bad.status, 400);
  } finally {
    app.close();
  }
});
