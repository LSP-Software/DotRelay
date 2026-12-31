import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RecoveryArea,
  type RecoveryAreaProps,
} from "./workspace-recovery-views";

const render = (accountUnlocked: boolean): string => {
  const props = {
    sessionActive: true,
    deviceActive: true,
    connection: "online",
    deviceSetupInProgress: false,
    recoveryBusy: false,
    recoveryMessage: null,
    recoveryError: null,
    recoveryWrappers: ["recovery-code", "password"].map((type) => ({
      wrapperId: type,
      type,
      object: "",
      createdAt: new Date(0).toISOString(),
    })),
    passkeyAvailable: false,
    unlockMethodOffers: [],
    unlockMethod: "recovery-code",
    accountUnlocked,
    unlockInput: "",
    password: "",
    transferIdInput: "",
    deviceId: "00000000-0000-4000-8000-000000000001",
    peerDevices: [],
    sentTransfer: null,
    transferTarget: null,
    addPasswordOpen: false,
    addPassword: "",
  } as unknown as RecoveryAreaProps;
  return renderToStaticMarkup(<RecoveryArea {...props} />).replace(/\s+/g, " ");
};

// The server gives a browser without a Device only the recovery code's
// wrapper (ADR 0013, ADR 0020), so a password or passkey can't replace it.
test("the recovery page says only the recovery code survives losing every device", () => {
  for (const unlocked of [true, false]) {
    const page = render(unlocked);
    expect(page).toContain("only your recovery code can get your values back");
    expect(page).toContain("lose every device and your recovery code");
    expect(page).not.toContain("every recovery method");
  }
});
