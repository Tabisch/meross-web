import { test, after, before } from 'node:test';
import { strict as assert } from 'node:assert';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { runSetup, scanWifi, getDeviceInfo, validateSetupRequest, normalizeMqttServer } from './setup.js';
import { createApp } from './server.js';

/** Minimal fake Meross device speaking the unencrypted HTTP protocol. */
const received: any[] = [];
let device: Server;
let deviceAddr: string;

const reply = (msg: any, payload: any) => ({
  header: {
    ...msg.header,
    method: msg.header.method === 'GET' ? 'GETACK' : 'SETACK',
  },
  payload,
});

before(async () => {
  device = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const msg = JSON.parse(body);
    received.push(msg);
    let payload: any = {};
    switch (msg.header.namespace) {
      case 'Appliance.System.All':
        payload = {
          all: {
            system: {
              hardware: {
                type: 'mss310',
                subType: 'eu',
                version: '2.0.0',
                uuid: '1234567890abcdef1234567890abcdef',
                macAddress: 'aa:bb:cc:dd:ee:ff',
              },
              firmware: { version: '2.1.4', innerIp: '10.10.10.1' },
            },
          },
        };
        break;
      case 'Appliance.System.Ability':
        payload = { ability: { 'Appliance.Config.Wifi': {} } };
        break;
      case 'Appliance.Config.WifiList':
        payload = {
          wifiList: [
            { ssid: Buffer.from('Weak').toString('base64'), bssid: '11:11:11:11:11:11', channel: 1, encryption: 6, cipher: 3, signal: 20 },
            { ssid: Buffer.from('Home').toString('base64'), bssid: '22:22:22:22:22:22', channel: 6, encryption: 6, cipher: 3, signal: 90 },
          ],
        };
        break;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply(msg, payload)));
  });
  await new Promise<void>((r) => device.listen(0, '127.0.0.1', r));
  deviceAddr = `127.0.0.1:${(device.address() as AddressInfo).port}`;
});

after(() => device.close());

test('validateSetupRequest enforces the CLI rules', () => {
  assert.deepEqual(validateSetupRequest({ mqtt: ['mqtt.local:8883'] }), []);
  assert.match(validateSetupRequest({}).join(), /WiFi details, an MQTT server/);
  assert.match(
    validateSetupRequest({ wifi: { ssid: 'x', password: 'short' } }).join(),
    /8 and 64/
  );
  assert.match(
    validateSetupRequest({ wifi: { ssid: 'a'.repeat(33) } }).join(),
    /1 and 32/
  );
  assert.match(
    validateSetupRequest({ userId: 1.5, mqtt: ['x'] }).join(),
    /whole number/
  );
});

test('normalizeMqttServer accepts common inputs', () => {
  assert.equal(normalizeMqttServer('mqtt.local'), 'mqtts://mqtt.local');
  assert.equal(normalizeMqttServer(' mqtt.local:1883 '), 'mqtt://mqtt.local:1883');
  assert.equal(normalizeMqttServer('192.168.1.10:8883'), 'mqtt://192.168.1.10:8883');
  assert.equal(normalizeMqttServer('mqtts://broker:9000'), 'mqtts://broker:9000');
});

test('getDeviceInfo returns a summary', async () => {
  const info = await getDeviceInfo({ ip: deviceAddr });
  assert.equal(info.model, 'mss310 eu');
  assert.equal(info.macAddress, 'aa:bb:cc:dd:ee:ff');
});

test('scanWifi decodes SSIDs and sorts by signal', async () => {
  const list = await scanWifi({ ip: deviceAddr });
  assert.deepEqual(
    list.map((n) => n.ssid),
    ['Home', 'Weak']
  );
});

test('runSetup sends MQTT then WiFi and returns broker login', async () => {
  received.length = 0;
  const result = await runSetup({
    ip: deviceAddr,
    userId: 42,
    key: 'secret',
    mqtt: ['192.168.1.10:8883'],
    wifi: { ssid: 'Home', password: 'password123', channel: 6, encryption: 6, cipher: 3, bssid: '22:22:22:22:22:22' },
    setTime: true,
  });

  assert.equal(result.ok, true, result.error);
  assert.deepEqual(
    result.steps.map((s) => s.step),
    ['Connect to device', 'Set device time', 'Configure MQTT server', 'Configure WiFi']
  );
  assert.equal(result.brokerLogin?.username, 'aa:bb:cc:dd:ee:ff');
  assert.match(result.brokerLogin!.password, /^42_[0-9a-f]{32}$/);
  assert.equal(result.brokerLogin?.deviceKey, 'secret');
  assert.equal(result.rebooting, true);

  const key = received.find((m) => m.header.namespace === 'Appliance.Config.Key');
  assert.equal(key.payload.key.userId, '42');
  assert.equal(key.payload.key.key, 'secret');
  assert.equal(key.payload.key.gateway.host, '192.168.1.10');
  assert.equal(key.payload.key.gateway.port, 8883);

  const wifi = received.find((m) => m.header.namespace === 'Appliance.Config.Wifi');
  assert.equal(Buffer.from(wifi.payload.wifi.ssid, 'base64').toString(), 'Home');
  assert.equal(Buffer.from(wifi.payload.wifi.password, 'base64').toString(), 'password123');

  const namespaces = received.map((m) => m.header.namespace);
  assert.ok(
    namespaces.indexOf('Appliance.Config.Key') < namespaces.indexOf('Appliance.Config.Wifi'),
    'WiFi must be configured last'
  );
});

test('runSetup reports unreachable devices instead of throwing', async () => {
  const result = await runSetup({ ip: '127.0.0.1:1', mqtt: ['mqtt.local'] });
  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].ok, false);
});

test('web server serves the page and the setup API', async () => {
  const app = createApp();
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Meross device setup/);

    const bad = await fetch(base + '/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: deviceAddr }),
    });
    assert.equal(bad.status, 400);

    const form = await fetch(base + '/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'a=b',
    });
    assert.equal(form.status, 415);

    const ok = await fetch(base + '/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: deviceAddr, mqtt: ['mqtt.local:1883'], userId: '0' }),
    });
    const body = await ok.json();
    assert.equal(ok.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.match(body.brokerLogin.password, /^0_/);
    // Blank MQTT password means the device is given the default key
    assert.equal(body.brokerLogin.deviceKey, 'meross');
    const key = received.findLast((m) => m.header.namespace === 'Appliance.Config.Key');
    assert.equal(key.payload.key.gateway.host, 'mqtt.local');
    assert.equal(key.payload.key.gateway.port, 1883);

    const bare = await fetch(base + '/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: deviceAddr, mqtt: ['broker.home'] }),
    });
    assert.equal(bare.status, 200);
    const key2 = received.findLast((m) => m.header.namespace === 'Appliance.Config.Key');
    assert.equal(key2.payload.key.gateway.port, 8883);
  } finally {
    app.close();
  }
});
