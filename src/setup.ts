/**
 * Thin wrapper around @meross/lib that performs the same steps as the
 * `meross setup` / `meross info` CLI commands, but returns plain data instead
 * of printing to a terminal so it can be driven from the web UI.
 *
 * Nothing in here changes how the library talks to a device: the order of
 * operations (info → abilities → key exchange → time → MQTT → WiFi) mirrors
 * packages/cli/src/meross-setup.ts.
 */
import {
  CloudCredentials,
  Device,
  HTTPTransport,
  Namespace,
  WifiAccessPoint,
  computeDevicePassword,
  computePresharedPrivateKey,
} from '@meross/lib';
import { generateTimestamp } from '@meross/lib/utils';

export const DEFAULT_IP = '10.10.10.1';
export const DEFAULT_KEY = 'meross';

export type ConnectionOptions = {
  ip?: string;
  /** Meross "user id" — what the UI calls MQTT user */
  userId?: number;
  /** Meross shared "key" — what the UI calls MQTT password */
  key?: string;
};

export type SetupRequest = ConnectionOptions & {
  wifi?: {
    ssid?: string;
    password?: string;
    bssid?: string;
    channel?: number;
    encryption?: number;
    cipher?: number;
  };
  mqtt?: string[];
  setTime?: boolean;
};

export type DeviceSummary = {
  model: string;
  uuid: string;
  macAddress: string;
  hardwareVersion: string;
  firmwareVersion: string;
  ip?: string;
  currentMqtt?: string;
};

export type WifiNetwork = {
  ssid?: string;
  bssid?: string;
  channel?: number;
  encryption?: number;
  cipher?: number;
  signal?: number;
};

export type SetupStep = { step: string; ok: boolean; error?: string };

export type SetupResult = {
  ok: boolean;
  device?: DeviceSummary;
  steps: SetupStep[];
  /** Credentials the device will use when it logs in to the MQTT broker */
  brokerLogin?: {
    username: string;
    password: string;
    /** The key now stored on the device; Home Assistant / Meross LAN needs it */
    deviceKey: string;
  };
  topics?: { publish: string; subscribe: string };
  rebooting?: boolean;
  error?: string;
};

export class ValidationError extends Error {}

/**
 * Turns what a user is likely to type ("mqtt.local", "mqtt.local:1883",
 * "192.168.1.10:8883", "mqtts://broker") into a URL the library's
 * configureMQTTBrokersAndCredentials() always understands. Without a port we
 * default to 8883 (MQTT over TLS), which is what Meross devices expect.
 */
export function normalizeMqttServer(server: string): string {
  const value = server.trim();
  if (value.includes('://')) return value;

  const match = value.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!match) return value;

  const [, host, port] = match;
  return port ? `mqtt://${host}:${port}` : `mqtts://${host}`;
}

/** Same rules the CLI applies before talking to the device. */
export function validateSetupRequest(req: SetupRequest): string[] {
  const errors: string[] = [];
  const { wifi, mqtt = [], userId, key, ip } = req;

  if (ip !== undefined && !/^[A-Za-z0-9.\-:\[\]]+$/.test(ip)) {
    errors.push('Device address is not a valid IP address or hostname');
  }

  if (userId !== undefined && (!Number.isInteger(userId) || userId < 0)) {
    errors.push('MQTT user must be a whole number (0 or greater)');
  }

  if (key !== undefined && typeof key !== 'string') {
    errors.push('MQTT password must be text');
  }

  if (wifi) {
    const { ssid, password, bssid, channel } = wifi;
    if (ssid !== undefined && (ssid.length < 1 || ssid.length > 32)) {
      errors.push('WiFi name (SSID) must be between 1 and 32 characters');
    }
    if (bssid && bssid.length > 17) {
      errors.push('WiFi BSSID must be at most 17 characters');
    }
    if (password && (password.length < 8 || password.length > 64)) {
      errors.push('WiFi password must be between 8 and 64 characters');
    }
    if (channel !== undefined && (channel < 1 || channel > 13)) {
      errors.push('WiFi channel must be between 1 and 13');
    }
  }

  for (const server of mqtt) {
    if (!server.trim()) {
      errors.push('MQTT server cannot be empty');
    } else if (/\s/.test(server.trim())) {
      errors.push(`MQTT server "${server}" must not contain spaces`);
    } else {
      try {
        const { hostname, port } = new URL(normalizeMqttServer(server));
        if (!hostname) throw new Error();
        if (port && (Number(port) < 1 || Number(port) > 65535)) throw new Error();
      } catch {
        errors.push(`MQTT server "${server}" is not a valid address`);
      }
    }
  }

  if (!wifi?.ssid && !wifi?.bssid && mqtt.length === 0) {
    errors.push('Enter WiFi details, an MQTT server, or both');
  }

  return errors;
}

/**
 * Connects to the device the same way the CLI does: fetch info + abilities,
 * then do the ECDH key exchange if the device needs it.
 */
export async function connect(options: ConnectionOptions = {}) {
  const { ip = DEFAULT_IP, userId = 0, key = DEFAULT_KEY } = options;

  const credentials = new CloudCredentials(userId, key);
  const transport = new HTTPTransport({
    url: `http://${ip}/config`,
    credentials,
  });
  const device = new Device();
  device.setTransport(transport);

  const all = await device.fetchDeviceInfo();
  await device.fetchDeviceAbilities();

  if (
    device.hasAbility(Namespace.ENCRYPT_ECDHE) &&
    !device.encryptionKeys.sharedKey
  ) {
    const privateKey = computePresharedPrivateKey(
      device.id,
      key,
      device.hardware.macAddress
    );
    await device.setPrivateKey(Buffer.from(privateKey, 'base64'));
    await device.exchangeKeys();
  }

  return { device, credentials, info: summarize(all, ip) };
}

function summarize(all: Record<string, any>, ip: string): DeviceSummary {
  const hw = all?.system?.hardware ?? {};
  const fw = all?.system?.firmware ?? {};
  return {
    model: [hw.type, hw.subType].filter(Boolean).join(' '),
    uuid: hw.uuid,
    macAddress: hw.macAddress,
    hardwareVersion: hw.version,
    firmwareVersion: fw.version,
    ip: fw.innerIp || ip,
    currentMqtt: fw.server ? `${fw.server}:${fw.port}` : undefined,
  };
}

export async function getDeviceInfo(
  options: ConnectionOptions = {}
): Promise<DeviceSummary> {
  const { info } = await connect(options);
  return info;
}

export async function scanWifi(
  options: ConnectionOptions = {}
): Promise<WifiNetwork[]> {
  const { device } = await connect(options);
  const list = await device.fetchNearbyWifi();

  return list
    .map(({ ssid, bssid, channel, encryption, cipher, signal }) => ({
      ssid,
      bssid,
      channel,
      encryption,
      cipher,
      signal,
    }))
    .sort((a, b) => (b.signal ?? 0) - (a.signal ?? 0));
}

export async function runSetup(req: SetupRequest): Promise<SetupResult> {
  const errors = validateSetupRequest(req);
  if (errors.length) {
    throw new ValidationError(errors.join('\n'));
  }

  const steps: SetupStep[] = [];
  const track = async <T>(step: string, fn: () => Promise<T>) => {
    try {
      const result = await fn();
      steps.push({ step, ok: true });
      return result;
    } catch (e: any) {
      steps.push({ step, ok: false, error: e?.message ?? String(e) });
      throw e;
    }
  };

  const { userId = 0, key = DEFAULT_KEY, mqtt = [], wifi, setTime } = req;
  const result: SetupResult = { ok: false, steps };

  try {
    const { device, credentials, info } = await track('Connect to device', () =>
      connect(req)
    );
    result.device = info;

    if (setTime) {
      await track('Set device time', () =>
        device.configureDeviceTime(
          generateTimestamp(),
          Intl.DateTimeFormat().resolvedOptions().timeZone
        )
      );
    }

    if (mqtt.length) {
      await track('Configure MQTT server', () =>
        device.configureMQTTBrokersAndCredentials(
          mqtt.map(normalizeMqttServer),
          credentials
        )
      );
      result.brokerLogin = {
        username: info.macAddress,
        password: computeDevicePassword(info.macAddress as any, key, userId),
        deviceKey: key,
      };
      result.topics = {
        publish: `/appliance/${info.uuid}/publish`,
        subscribe: `/appliance/${info.uuid}/subscribe`,
      };
    }

    // WiFi goes last because the device reboots afterwards.
    if (wifi && (wifi.ssid || wifi.bssid)) {
      const accessPoint = new WifiAccessPoint({
        ssid: wifi.ssid,
        password: wifi.password || undefined,
        bssid: wifi.bssid || undefined,
        channel: wifi.channel,
        encryption: wifi.encryption,
        cipher: wifi.cipher,
      });
      result.rebooting = await track('Configure WiFi', () =>
        device.configureWifi(accessPoint)
      );
    }

    result.ok = true;
  } catch (e: any) {
    result.error = e?.message ?? String(e);
  }

  return result;
}
