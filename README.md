# meross-web

A small local web page for setting up Meross devices without the Meross app, so they talk to
your own MQTT broker (Mosquitto, Home Assistant, …) instead of the Meross cloud.

It asks for the things you actually care about:

- **WiFi name (SSID)** and **WiFi password** (with a "Scan for networks" button)
- **MQTT server**, **MQTT user** and **MQTT password**

> [!NOTE]
> This is a separate tool built **on top of** [`@meross/lib`](https://www.npmjs.com/package/@meross/lib)
> from [bytespider/meross](https://github.com/bytespider/meross), which it uses as a normal npm
> dependency. It is not a fork or continuation of that project. For the `meross` command line tools
> (`meross info`, `meross setup`), use the upstream project.

Under the hood it calls the same `@meross/lib` functions as `meross setup`, in the same order
(device info → key exchange → time → MQTT → WiFi).

> [!WARNING]
> **Bluetooth setup has only been tested with the MSS301-EU plug.** Other models may work, but
> they are untested. If you try another device, please report whether it worked.

## Requirements

Node.js 18 or newer.

## Run it

```bash
./start-web.sh        # macOS / Linux
start-web.cmd         # Windows
npm install && npm start   # any platform
```

Then open <http://localhost:8080> and follow the four steps on the page:

1. Put the device in pairing mode and connect your computer to its WiFi (`Meross_…`), then click **Find device**.
2. Pick your WiFi network from the scan (or type its name) and enter the password.
3. Enter your MQTT server, e.g. `192.168.1.10:8883`. A server without a port uses `8883` (MQTT over TLS).
4. Click **Set up device**. The device restarts and joins your WiFi.

### Over Bluetooth (newer devices)

> [!WARNING]
> **Bluetooth setup has only been tested with the MSS301-EU plug.** The models listed below are
> expected to work based on community reverse engineering, but they are untested.

Newer Meross devices (for example MSS110, MSS210, MSS305, MSS310, MSS425FC, MSS510X, MSS620,
MSS630, MSS710, MSL120DA, MSL210, MRS100, EM06) can also be set up over Bluetooth. Your computer
stays on its normal WiFi the whole time.

1. Open the page in **Chrome or Edge** (Windows, macOS, Linux or Android). Safari, iOS and Firefox
   have no Web Bluetooth; use *Device WiFi* there.
2. In step 1 choose **Bluetooth**, put the device in pairing mode and click **Connect via Bluetooth**.
3. Continue with steps 2–4 as above. The device drops the Bluetooth connection when it switches
   to your WiFi; that is expected.

The browser only moves bytes over Bluetooth (`public/ble.js`: GATT service `0xA00A`, write `0xB002`,
notify `0xB003`, frames `55AA | length | JSON | CRC32 | AA55`). The messages themselves are built
and signed by the server with the unchanged `@meross/lib` (`src/ble.ts`), so they are the same
messages `meross setup` sends over HTTP. The protocol comes from community reverse engineering
([MerossBLE](https://github.com/Fabi019/MerossBLE)); only some models are confirmed.

Options: `--port <n>` (default `8080`) and `--host <addr>` (default `127.0.0.1`, so only this
computer can open the page). Set `LOG_LEVEL=debug` to see the messages sent to the device.

## About the MQTT user and password

Meross devices don't take an MQTT username/password directly. They take a numeric **user id**
and a **key**, and log in to the broker as:

- username: the device's MAC address
- password: `<user id>_<md5(MAC address + key)>`

The page's *MQTT user* field is that user id and *MQTT password* is the key (it is also used to sign
messages, exactly like `meross setup -u <user> -k <key>`). After setup the page shows the exact
broker username and password, with copy buttons, so you can add them to Mosquitto / Home Assistant.

## Home Assistant (Meross LAN)

After setup the page shows the MQTT login the device uses and its **device key**. Enter that key
in Meross LAN. If you left the MQTT password empty, the key is `meross`.

## Development

```bash
npm run dev    # run from source with tsx
npm test       # tests use a fake device, no hardware needed
```

## Credits

Device protocol, message signing and key exchange come from
[`@meross/lib`](https://github.com/bytespider/meross) by Rob Griffiths (ISC). Bluetooth protocol
details come from community reverse engineering ([MerossBLE](https://github.com/Fabi019/MerossBLE)).
