// Types for ble.js (plain JS so the browser can load it as is).
export declare const SERVICE_UUID: number;
export declare const WRITE_UUID: number;
export declare const NOTIFY_UUID: number;
export declare const CHUNK_SIZE: number;
export declare const CHUNK_DELAY_MS: number;
export declare const DEFAULT_TIMEOUT_MS: number;

export declare function crc32(bytes: Uint8Array): number;
export declare function encodeFrame(message: string | object): Uint8Array;
export declare function chunk(bytes: Uint8Array, size?: number): Uint8Array[];
export declare function isSupported(): boolean;

export declare class FrameDecoder {
  reset(): void;
  /** Returns the JSON text once a frame is complete, otherwise null. */
  push(bytes: Uint8Array | ArrayLike<number>): string | null;
}

export declare class MerossBle {
  static pick(): Promise<MerossBle>;
  constructor(device: any);
  readonly name: string;
  readonly connected: boolean;
  onDisconnect: (() => void) | null;
  connect(): Promise<void>;
  disconnect(): void;
  request(
    message: object,
    options?: { timeout?: number; expectReply?: boolean }
  ): Promise<any>;
}
