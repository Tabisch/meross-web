# Meross web setup

A small local web page for setting up Meross devices without the Meross app.
It asks for the things you actually care about:

- **WiFi name (SSID)** and **WiFi password** (with a "Scan for networks" button)
- **MQTT server**, **MQTT user** and **MQTT password**

Under the hood it calls the same `@meross/lib` functions as `meross setup`, in the same order
(device info → key exchange → time → MQTT → WiFi).

## Run it

From the repository root:

```bash
npm install
npm run build
node packages/web/dist/server.js
```

Then open <http://localhost:8080> and follow the four steps on the page:

1. Put the device in pairing mode and connect your computer to its WiFi (`Meross_…`), then click **Find device**.
2. Pick your WiFi network from the scan (or type its name) and enter the password.
3. Enter your MQTT server, e.g. `192.168.1.10:8883`. A server without a port uses `8883` (MQTT over TLS).
4. Click **Set up device**. The device restarts and joins your WiFi.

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

## Development

```bash
npm run dev --workspace=@meross/web   # run from source with tsx
npm test --workspace=@meross/web      # tests use a fake device, no hardware needed
```
