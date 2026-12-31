import type { ServerProfilePin } from "@dotrelay/contracts";

export type DeviceStorageScope = Readonly<{
  readonly pin: ServerProfilePin;
  readonly deviceId: Uint8Array;
}>;

export type EncryptedDeviceRecord = Readonly<{
  readonly version: 1;
  readonly scope: DeviceStorageScope;
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly wrappingKey?: CryptoKey;
}>;

export type DeviceRecordStore = Readonly<{
  read(scope: DeviceStorageScope): Promise<EncryptedDeviceRecord | null>;
  write(record: EncryptedDeviceRecord): Promise<void>;
  remove(scope: DeviceStorageScope): Promise<void>;
  wipe?(pin: ServerProfilePin): Promise<void>;
  list?(pin: ServerProfilePin): Promise<readonly EncryptedDeviceRecord[]>;
}>;

export type CredentialStore = Readonly<{
  get(service: string, account: string): Promise<Uint8Array | null>;
  set(service: string, account: string, secret: Uint8Array): Promise<void>;
  delete(service: string, account: string): Promise<void>;
}>;

export const scopeKey = (scope: DeviceStorageScope): string => {
  if (scope.deviceId.length !== 16)
    throw new TypeError("device id must be 16 bytes");
  const deviceHex = [...scope.deviceId]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${scope.pin.origin}\0${scope.pin.serverProfileId}\0${deviceHex}`;
};

const base64Url = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

export const credentialAccount = (scope: DeviceStorageScope): string =>
  `v1:${base64Url(scopeKey(scope))}`;

/** The pre-v1 account format is retained only for one-time migration. */
export const legacyCredentialAccount = (scope: DeviceStorageScope): string =>
  scopeKey(scope);

export const DOTRELAY_CREDENTIAL_SERVICE = "dotrelay-device-wrap" as const;

/**
 * Credential account holding this Device's locally recovered Account Master
 * Key. Only Device storages that run in a trusted local process (the CLI)
 * persist the AMK; browser devices keep it in memory and never store it.
 */
export const accountKeyCredentialAccount = (
  scope: DeviceStorageScope,
): string => `amk:${base64Url(scopeKey(scope))}`;

export const zeroize = (value: Uint8Array | undefined): void => {
  value?.fill(0);
};
