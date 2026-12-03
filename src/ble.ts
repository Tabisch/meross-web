/**
 * Server side of Bluetooth setup.
 *
 * Over Bluetooth the browser only moves bytes (public/ble.js). The messages
 * themselves are produced here by the unchanged @meross/lib `Device` methods:
 * we give the Device a transport that records the message instead of sending
 * it, so signing, MQTT broker parsing and WiFi password encryption are exactly
 * what `meross setup` would send over HTTP.
 */
import {
  CloudCredentials,
  Device,
  Namespace,
  Transport,
  WifiAccessPoint,
  computeDevicePassword,
  type TransportSendOptions,
} from '@meross/lib';
import { ConfigureWifiXMessage } from '@meross/lib/messages';
import { generateTimestamp } from '@meross/lib/utils';
import {
  DEFAULT_KEY,
  ValidationError,
  normalizeMqttServer,
  validateSetupRequest,
  type SetupRequest,
} from './setup.js';

export const BLE_STEPS = ['info', 'wifiList', 'time', 'mqtt', 'wifi'] as const;
export type BleStep = (typeof BLE_STEPS)[number];

/** Hardware fields from the device's Appliance.System.All reply. */
export type BleHardware = {
  type?: string;
  uuid?: string;
  macAddress?: string;
};

export type BleBuildRequest = SetupRequest & {
  step: BleStep;
  hardware?: BleHardware;
  timezone?: string;
};

export type BleBuildResult = {
  /** The {header, payload} message the browser should send over Bluetooth */
  message: Record<string, any>;
  brokerLogin?: {
    username: string;
    password: string;
    /** The key now stored on the device; Home Assistant / Meross LAN needs it */
    deviceKey: string;
  };
  topics?: { publish: string; subscribe: string };
};

const RESPONSE_METHOD: Record<string, string> = { GET: 'GETACK', SET: 'SETACK' };

/** Records the message the library would send and answers with an empty ack. */
class CaptureTransport extends Transport {
  captured?: Record<string, any>;

  constructor(credentials: CloudCredentials) {
    super({ credentials });
    this.id = 'meross-web/ble';
  }

  protected async _send({ message }: TransportSendOptions) {
    this.captured = JSON.parse(JSON.stringify(message));
    return {
      header: {
        ...message.header,
        method: RESPONSE_METHOD[message.header?.method] ?? 'SETACK',
      },
      payload: { wifiList: [], all: { system: {} }, ability: {} },
    };
  }
}

function requireHardware(hw: BleHardware | undefined): Required<BleHardware> {
  const { type, uuid, macAddress } = hw ?? {};
  if (!type || !uuid || !macAddress) {
    throw new ValidationError(
      'Device details are missing. Connect to the device over Bluetooth first.'
    );
  }
  for (const v of [type, uuid, macAddress]) {
    if (typeof v !== 'string' || v.length > 64) {
      throw new ValidationError('Device details are not valid');
    }
  }
  return { type, uuid, macAddress };
}

export async function buildBleMessage(
  req: BleBuildRequest
): Promise<BleBuildResult> {
  const { step, userId = 0, key = DEFAULT_KEY } = req;
  if (!BLE_STEPS.includes(step)) {
    throw new ValidationError(`Unknown Bluetooth step "${step}"`);
  }

  const credentials = new CloudCredentials(userId, key);
  const transport = new CaptureTransport(credentials);
  const device = new Device();
  device.setTransport(transport);

  const result = () => {
    if (!transport.captured) throw new Error('No message was produced');
    return transport.captured;
  };

  switch (step) {
    case 'info':
      await device.fetchDeviceInfo();
      return { message: result() };

    case 'wifiList':
      await device.fetchNearbyWifi();
      return { message: result() };

    case 'time': {
      const timezone =
        req.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
      await device.configureDeviceTime(generateTimestamp(), timezone);
      return { message: result() };
    }

    case 'mqtt': {
      const { mqtt = [] } = req;
      if (!mqtt.length) throw new ValidationError('Enter an MQTT server');
      const errors = validateSetupRequest({ mqtt, userId, key });
      if (errors.length) throw new ValidationError(errors.join('\n'));
      const { uuid, macAddress } = requireHardware(req.hardware);

      await device.configureMQTTBrokersAndCredentials(
        mqtt.map(normalizeMqttServer),
        credentials
      );
      return {
        message: result(),
        brokerLogin: {
          username: macAddress,
          password: computeDevicePassword(macAddress as any, key, userId),
          deviceKey: key,
        },
        topics: {
          publish: `/appliance/${uuid}/publish`,
          subscribe: `/appliance/${uuid}/subscribe`,
        },
      };
    }

    case 'wifi': {
      const { wifi } = req;
      if (!wifi?.ssid && !wifi?.bssid) {
        throw new ValidationError('Enter the WiFi name (SSID)');
      }
      const errors = validateSetupRequest({ wifi });
      if (errors.length) throw new ValidationError(errors.join('\n'));
      const { type, uuid, macAddress } = requireHardware(req.hardware);

      // Bluetooth-capable devices use WifiX (encrypted password), like the
      // official app does; Device.configureWifi picks it from the ability.
      const bleDevice = new Device({
        model: type,
        hardware: { uuid, macAddress: macAddress as any },
      });
      bleDevice.ability = { [Namespace.CONFIG_WIFIX]: {} };
      bleDevice.setTransport(transport);

      const accessPoint = new WifiAccessPoint({
        ssid: wifi.ssid,
        password: wifi.password || undefined,
        bssid: wifi.bssid || undefined,
        channel: wifi.channel,
        encryption: wifi.encryption,
        cipher: wifi.cipher,
      });
      if (accessPoint.password) {
        await bleDevice.configureWifi(accessPoint);
      } else {
        // Open network: nothing to encrypt, which configureWifi requires.
        await transport.send({
          message: new ConfigureWifiXMessage({ wifiAccessPoint: accessPoint }),
        });
      }
      return { message: result() };
    }
  }
}
