#!/usr/bin/env node

/**
 * Tiny dependency-free HTTP server for the Meross setup wizard.
 *
 *   npx meross-web            → http://localhost:8080
 *   npx meross-web --port 3000 --host 0.0.0.0
 */
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  getDeviceInfo,
  runSetup,
  scanWifi,
  ValidationError,
  type ConnectionOptions,
  type SetupRequest,
} from './setup.js';
import { buildBleMessage } from './ble.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', 'public');
const INDEX_HTML = join(PUBLIC_DIR, 'index.html');
const BLE_JS = join(PUBLIC_DIR, 'ble.js');
const MAX_BODY = 64 * 1024;

type Handlers = {
  getDeviceInfo: typeof getDeviceInfo;
  scanWifi: typeof scanWifi;
  runSetup: typeof runSetup;
  buildBleMessage?: typeof buildBleMessage;
};

const defaultHandlers: Handlers = {
  getDeviceInfo,
  scanWifi,
  runSetup,
  buildBleMessage,
};

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ValidationError('Request too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new ValidationError('Request body is not valid JSON');
  }
}

function connectionFrom(body: any): ConnectionOptions {
  const opts: ConnectionOptions = {};
  if (body.ip) opts.ip = String(body.ip).trim();
  if (body.userId !== undefined && body.userId !== '')
    opts.userId = Number(body.userId);
  if (body.key) opts.key = String(body.key);
  return opts;
}

/** Turn low-level network errors into something a user can act on. */
export function friendlyError(e: any): string {
  const msg: string = e?.message ?? String(e);
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|timeout|aborted/i.test(msg)) {
    return `Could not reach the device. Make sure this computer is connected to the device's own WiFi (usually named "Meross_…") and the address is correct. (${msg})`;
  }
  return msg;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function createApp(
  handlers: Handlers = defaultHandlers,
  { localOnly = true }: { localOnly?: boolean } = {}
) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    // Guard against DNS-rebinding when only listening on loopback.
    const hostname = String(req.headers.host ?? '').replace(/:\d+$/, '');
    if (localOnly && !LOCAL_HOSTS.has(hostname)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const html = await readFile(INDEX_HTML);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/ble.js') {
        const js = await readFile(BLE_JS);
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(js);
        return;
      }

      if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      // Only accept JSON posts so other web pages can't drive the device via a form.
      if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
        sendJson(res, 415, { error: 'Expected application/json' });
        return;
      }

      const body = await readJson(req);

      switch (url.pathname) {
        case '/api/device':
          sendJson(res, 200, await handlers.getDeviceInfo(connectionFrom(body)));
          return;
        case '/api/wifi':
          sendJson(res, 200, await handlers.scanWifi(connectionFrom(body)));
          return;
        case '/api/setup': {
          const request: SetupRequest = {
            ...connectionFrom(body),
            wifi: body.wifi,
            mqtt: Array.isArray(body.mqtt) ? body.mqtt.map(String) : [],
            setTime: Boolean(body.setTime),
          };
          const result = await handlers.runSetup(request);
          if (result.error) result.error = friendlyError({ message: result.error });
          sendJson(res, result.ok ? 200 : 502, result);
          return;
        }
        case '/api/ble/build': {
          const build = handlers.buildBleMessage ?? buildBleMessage;
          sendJson(
            res,
            200,
            await build({
              ...connectionFrom(body),
              step: body.step,
              hardware: body.hardware,
              timezone: body.timezone ? String(body.timezone) : undefined,
              wifi: body.wifi,
              mqtt: Array.isArray(body.mqtt) ? body.mqtt.map(String) : [],
            })
          );
          return;
        }
        default:
          sendJson(res, 404, { error: 'Not found' });
      }
    } catch (e: any) {
      if (e instanceof ValidationError) {
        sendJson(res, 400, { error: e.message });
      } else {
        sendJson(res, 502, { error: friendlyError(e) });
      }
    }
  });
}

const isMain = (() => {
  try {
    return (
      !!process.argv[1] &&
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', short: 'p', default: process.env.PORT ?? '8080' },
      host: { type: 'string', default: process.env.HOST ?? '127.0.0.1' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(`Usage: meross-web [--port 8080] [--host 127.0.0.1]

Starts a local web page for setting up Meross devices
(WiFi name/password and MQTT server/user/password), over the
device's own WiFi or over Bluetooth (Chrome / Edge).`);
    process.exit(0);
  }

  const port = Number(values.port);
  const host = values.host as string;
  const localOnly = ['127.0.0.1', 'localhost', '::1'].includes(host);
  createApp(defaultHandlers, { localOnly }).listen(port, host, () => {
    const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    console.log(`Meross setup is running at http://${shown}:${port}`);
    console.log('Open that address in your browser. Press Ctrl+C to stop.');
  });
}
