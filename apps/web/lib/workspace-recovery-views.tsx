import {
  ENCRYPTION_PASSWORD_MIN_LENGTH,
  encryptionPasswordAdvice,
  encryptionPasswordProblem,
  normalizeRecoveryCode,
} from "@dotrelay/client";
import {
  KeyRound,
  LockKeyhole,
  MonitorSmartphone,
  WifiOff,
} from "lucide-react";
import { useState } from "react";
import { CopyableCommand } from "@/components/copyable-command";
import { InlineCommand } from "@/components/inline-command";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AccountKeyWrapperEntry } from "@/lib/account-keys";
import type {
  AccountRecoveryUnlockMethod,
  UnlockMethodOffer,
} from "@/lib/account-recovery";
import { cn } from "@/lib/utils";

// The Recovery area: sign-in, device setup, offline retry, recovery-code
// setup, account unlock, and the unlocked status with its per-method
// actions, plus the one-time code dialog and the remove-password dialog.
// Presentation only: every value and action arrives through props.

const recoveryFormatDate = (iso: string | undefined): string => {
  if (!iso) return "unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

export type RecoveryAreaProps = Readonly<{
  readonly setupMode?: boolean;
  /** The account already has a device, so only the recovery code can unlock this browser. */
  readonly accountExistsElsewhere?: boolean;
  readonly sessionActive: boolean;
  readonly deviceActive: boolean;
  readonly connection: "loading" | "online" | "offline";
  readonly deviceSetupInProgress: boolean;
  readonly onDeviceSetup: () => void;
  readonly onRetry: () => void;
  readonly recoveryBusy: boolean;
  readonly recoveryLoaded?: boolean;
  readonly recoveryMessage: string | null;
  readonly recoveryError: string | null;
  readonly recoveryWrappers: readonly AccountKeyWrapperEntry[];
  readonly passkeyAvailable: boolean;
  readonly unlockMethodOffers: readonly UnlockMethodOffer[];
  readonly unlockMethod: AccountRecoveryUnlockMethod;
  readonly onUnlockMethodSelected: (
    method: AccountRecoveryUnlockMethod,
  ) => void;
  readonly accountUnlocked: boolean;
  readonly onSetupRecovery: () => void;
  readonly onUnlock: (
    method: AccountRecoveryUnlockMethod,
    secret: string,
  ) => void;
  readonly unlockInput: string;
  readonly onUnlockInput: (value: string) => void;
  readonly password: string;
  readonly onPassword: (value: string) => void;
  readonly transferIdInput: string;
  readonly onTransferIdInput: (value: string) => void;
  readonly deviceId: string | undefined;
  /** This browser's key fingerprint, from its local keys (ADR 0022). */
  readonly deviceFingerprint?: string | null;
  /**
   * The key fingerprint the person typed from the receiving Device's own
   * screen (ADR 0022). It is compared with the keys the server reports for
   * that Device; this view never shows the server's value to copy from.
   */
  readonly transferFingerprintInput?: string;
  readonly onTransferFingerprintInput?: (value: string) => void;
  readonly peerDevices:
    | readonly Readonly<{
        readonly id: string;
        readonly name?: string;
        readonly clientSummary?: string;
      }>[]
    | undefined;
  readonly sentTransfer: Readonly<{
    readonly transferId: string;
    readonly transferCode: string;
    readonly expiresAt: string;
    readonly recipientDeviceId: string;
  }> | null;
  readonly transferTarget: string | null;
  readonly onTransferTarget: (value: string | null) => void;
  readonly addPasswordOpen: boolean;
  readonly addPassword: string;
  readonly onAddPassword: (value: string) => void;
  readonly onAddPasswordOpen: (open: boolean) => void;
  /**
   * The encryption password this browser was unlocked with no longer meets
   * the policy; the person is asked to change it.
   */
  readonly passwordNeedsChange?: boolean;
  readonly onRotateRecoveryCode: () => void;
  readonly onAddEncryptionPassword: () => void;
  readonly onRemovePasswordDialogOpen: (open: boolean) => void;
  readonly onAddPasskey: () => void;
  readonly onRemovePasskeyDialogOpen: (open: boolean) => void;
  readonly onSendTransfer: () => void;
}>;

export const RecoveryArea = ({
  setupMode = false,
  accountExistsElsewhere = false,
  sessionActive,
  deviceActive,
  connection,
  deviceSetupInProgress,
  onDeviceSetup,
  onRetry,
  recoveryBusy,
  recoveryLoaded = true,
  recoveryMessage,
  recoveryError,
  recoveryWrappers,
  passkeyAvailable,
  unlockMethodOffers,
  unlockMethod,
  onUnlockMethodSelected,
  accountUnlocked,
  onSetupRecovery,
  onUnlock,
  unlockInput,
  onUnlockInput,
  password,
  onPassword,
  transferIdInput,
  onTransferIdInput,
  deviceId,
  deviceFingerprint = null,
  transferFingerprintInput = "",
  onTransferFingerprintInput,
  peerDevices,
  sentTransfer,
  transferTarget,
  onTransferTarget,
  addPasswordOpen,
  addPassword,
  onAddPassword,
  onAddPasswordOpen,
  passwordNeedsChange = false,
  onRotateRecoveryCode,
  onAddEncryptionPassword,
  onAddPasskey,
  onRemovePasswordDialogOpen,
  onRemovePasskeyDialogOpen,
  onSendTransfer,
}: RecoveryAreaProps) => {
  const newPasswordProblem = encryptionPasswordProblem(addPassword);
  // The wrappers list is readable before this browser has a Device. An
  // account with none has never been set up anywhere, so there is no
  // recovery code to ask for.
  const newAccount = recoveryLoaded && recoveryWrappers.length === 0;
  return (
    <section id="recovery" data-testid="recovery-area">
      {setupMode ? null : (
        <>
          <h2 className="font-heading text-lg font-semibold">Recovery</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            If you lose every device, only your recovery code can get your
            values back. Nobody else can recover them for you.
          </p>
        </>
      )}
      {recoveryError ? (
        <Alert
          className="mt-4 border-destructive/30 bg-destructive/10"
          role="alert"
        >
          <AlertTitle>Recovery needs attention</AlertTitle>
          <AlertDescription>{recoveryError}</AlertDescription>
        </Alert>
      ) : null}
      {!setupMode && recoveryMessage ? (
        <p
          className="mt-4 rounded-lg border border-primary/25 bg-primary/5 px-4 py-3 text-sm text-primary"
          role="status"
        >
          {recoveryMessage}
        </p>
      ) : null}
      {!sessionActive ? (
        <Card className="mt-6" data-testid="recovery-signin">
          <CardHeader>
            <CardTitle>Sign in first</CardTitle>
            <CardDescription>
              Signing in with GitHub only identifies your account. It never
              decrypts anything: the values stay ciphertext on the server until
              a device unlocks the account.
            </CardDescription>
          </CardHeader>
          <CardFooter>
            <a
              className="inline-flex h-8 items-center rounded-lg bg-primary px-2.5 text-sm font-medium text-primary-foreground"
              href="/sign-in"
            >
              Sign in
            </a>
          </CardFooter>
        </Card>
      ) : !deviceActive ? (
        <Card className="mt-6" data-testid="recovery-device-setup">
          <CardHeader>
            <CardTitle>
              {accountExistsElsewhere
                ? "Unlock this browser"
                : "Set up this browser"}
            </CardTitle>
            <CardDescription>
              {newAccount
                ? "This browser needs its own keys before it can open your workspace. It takes a few seconds."
                : "This browser needs its own keys to open your workspace."}
            </CardDescription>
          </CardHeader>
          {newAccount ? null : (
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {accountExistsElsewhere
                  ? "Your account is already set up on another device. Enter the recovery code you saved then to unlock this browser."
                  : "Already use DotRelay in the CLI or another browser? Unlock this browser with the recovery code you saved then."}
              </p>
              <Label htmlFor="lost-device-recovery-code">Recovery code</Label>
              <Input
                id="lost-device-recovery-code"
                type="password"
                autoComplete="off"
                value={unlockInput}
                onChange={(event) => onUnlockInput(event.target.value)}
                disabled={recoveryBusy}
              />
              <Button
                disabled={
                  recoveryBusy || connection !== "online" || !unlockInput.trim()
                }
                onClick={() => onUnlock("recovery-code", unlockInput)}
              >
                Unlock with recovery code
              </Button>
            </CardContent>
          )}
          {deviceSetupInProgress ? (
            <CardContent
              role="status"
              className="text-sm text-muted-foreground"
            >
              Setting up this browser…
            </CardContent>
          ) : accountExistsElsewhere ? null : (
            <CardFooter>
              <Button onClick={() => void onDeviceSetup()}>
                Set up browser
              </Button>
            </CardFooter>
          )}
        </Card>
      ) : connection === "offline" ? (
        <Card className="mt-6" data-testid="recovery-offline">
          <CardHeader>
            <CardTitle>
              <span className="flex items-center gap-2">
                <WifiOff aria-hidden="true" className="size-4 text-amber-300" />
                Recovery needs a connection to this server
              </span>
            </CardTitle>
            <CardDescription>
              The service that keeps your account's recovery methods is
              unreachable right now. Nothing was changed.
            </CardDescription>
          </CardHeader>
          <CardFooter>
            <Button disabled={recoveryBusy} onClick={() => onRetry()}>
              Try again
            </Button>
          </CardFooter>
        </Card>
      ) : !recoveryLoaded ? (
        <Card className="mt-6" data-testid="recovery-loading">
          <CardHeader>
            <CardTitle>Checking encryption keys</CardTitle>
            <CardDescription>
              Waiting for the server to confirm this account's recovery methods.
              If this takes too long, check the connection and try again.
            </CardDescription>
          </CardHeader>
          <CardFooter>
            <Button onClick={onRetry} variant="outline">
              Try again
            </Button>
          </CardFooter>
        </Card>
      ) : recoveryWrappers.length === 0 ? (
        <div data-testid="recovery-setup">
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>
                <span className="flex items-center gap-2">
                  <KeyRound
                    aria-hidden="true"
                    className="size-4 text-primary"
                  />
                  Protect this account
                </span>
              </CardTitle>
              <CardDescription>
                Save a recovery code so you can unlock your account if you lose
                this browser.
              </CardDescription>
            </CardHeader>
            <CardFooter>
              <Button disabled={recoveryBusy} onClick={() => onSetupRecovery()}>
                {recoveryBusy ? "Setting up…" : "Create recovery code"}
              </Button>
            </CardFooter>
          </Card>
        </div>
      ) : !accountUnlocked ? (
        <div data-testid="recovery-unlock">
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>
                <span className="flex items-center gap-2">
                  <LockKeyhole
                    aria-hidden="true"
                    className="size-4 text-primary"
                  />
                  Unlock this account
                </span>
              </CardTitle>
              <CardDescription>
                Choose how this browser unlocks the account. It will save a copy
                encrypted with this browser's device key for next time.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <fieldset
                aria-label="Unlock method"
                className="m-0 min-w-0 border-0 p-0"
              >
                <div className="flex flex-wrap gap-2">
                  {unlockMethodOffers.map((method) => (
                    <button
                      aria-pressed={unlockMethod === method.id}
                      className={cn(
                        "inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors",
                        !method.available && "opacity-50",
                        unlockMethod === method.id
                          ? "border-primary/50 bg-primary/10 text-primary"
                          : "border-input bg-input/30 hover:bg-muted/40",
                      )}
                      data-testid={`recovery-method-${method.id}`}
                      disabled={!method.available}
                      key={method.id}
                      onClick={() => onUnlockMethodSelected(method.id)}
                      type="button"
                    >
                      {method.label}
                      {!method.available ? (
                        <span className="text-xs text-muted-foreground">
                          {method.note ?? "not set up"}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              </fieldset>
              {unlockMethod === "recovery-code" ? (
                <div className="space-y-2">
                  <Label htmlFor="recovery-code-input">Recovery code</Label>
                  <Input
                    autoComplete="off"
                    data-testid="recovery-code-input"
                    disabled={recoveryBusy}
                    id="recovery-code-input"
                    onChange={(event) => onUnlockInput(event.target.value)}
                    placeholder="XXXX-XXXX-XXXX-…"
                    value={unlockInput}
                  />
                </div>
              ) : null}
              {unlockMethod === "password" ? (
                <div className="space-y-2">
                  <Label htmlFor="unlock-password">Encryption password</Label>
                  <Input
                    data-testid="unlock-password"
                    disabled={recoveryBusy}
                    id="unlock-password"
                    onChange={(event) => onPassword(event.target.value)}
                    type="password"
                    value={password}
                  />
                </div>
              ) : null}
              {unlockMethod === "transfer" ? (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="transfer-id-input">Transfer code</Label>
                    <Input
                      autoComplete="off"
                      data-testid="transfer-id-input"
                      disabled={recoveryBusy}
                      id="transfer-id-input"
                      onChange={(event) =>
                        onTransferIdInput(event.target.value)
                      }
                      placeholder="0123456789abcdef0123456789abcdef.fingerprint"
                      value={transferIdInput}
                    />
                  </div>
                  <div className="space-y-4 text-sm text-muted-foreground">
                    <p>
                      A transfer code is created by a device that already has
                      this account unlocked. It works once, and only for a few
                      minutes. It ends with that account's fingerprint, which
                      this browser checks before it accepts the key.
                    </p>
                    {deviceFingerprint ? (
                      <p data-testid="device-fingerprint">
                        If the sending device asks you to compare fingerprints,
                        this browser's is{" "}
                        <code className="text-foreground">
                          {deviceFingerprint}
                        </code>
                        .
                      </p>
                    ) : null}
                    <div className="space-y-2">
                      <p className="font-medium text-foreground">
                        From the CLI
                      </p>
                      <p>
                        On that device, run{" "}
                        <InlineCommand value="dotrelay device transfer" /> and
                        choose this browser from the list. It prints a transfer
                        code. Paste the whole code in the field above. Or run
                        this command, which already names this browser:
                      </p>
                      <CopyableCommand
                        data-testid="transfer-cli-command"
                        value={
                          deviceId
                            ? `dotrelay device transfer --to ${deviceId}`
                            : "dotrelay device transfer --to <this-browser-device-id>"
                        }
                      />
                      <p>
                        The id after <InlineCommand value="--to" /> is this
                        browser, not the device you run the command on.
                        {deviceId
                          ? null
                          : " Replace the placeholder with this browser's device id."}
                      </p>
                    </div>
                    <div className="space-y-2">
                      <p className="font-medium text-foreground">
                        From another browser
                      </p>
                      <ol className="list-decimal space-y-1 pl-5">
                        <li>
                          Open this Recovery page in a different browser that is
                          already unlocked.
                        </li>
                        <li>Choose "Send the key to another device".</li>
                        <li>
                          {deviceId ? (
                            <>
                              {"Select this browser ("}
                              <InlineCommand value={deviceId} />
                              {'), then choose "Create transfer".'}
                            </>
                          ) : (
                            'Select this browser, then choose "Create transfer".'
                          )}
                        </li>
                        <li>
                          Copy the transfer code it shows and paste it in the
                          field above.
                        </li>
                      </ol>
                    </div>
                  </div>
                </div>
              ) : null}
              <div className="flex items-center gap-3">
                <Button
                  data-testid="unlock-account"
                  disabled={
                    recoveryBusy ||
                    (unlockMethod === "recovery-code" && !unlockInput.trim()) ||
                    (unlockMethod === "password" && !password) ||
                    (unlockMethod === "transfer" && !transferIdInput.trim())
                  }
                  onClick={() =>
                    void onUnlock(
                      unlockMethod,
                      unlockMethod === "password"
                        ? password
                        : unlockMethod === "transfer"
                          ? transferIdInput
                          : unlockInput,
                    )
                  }
                >
                  {recoveryBusy ? "Unlocking…" : "Unlock"}
                </Button>
              </div>
            </CardContent>
          </Card>
          <Card className="mt-4">
            <CardHeader>
              <CardTitle>If none of these work</CardTitle>
              <CardDescription>
                Only your devices can decrypt your values. Signing in with
                GitHub only tells DotRelay who you are. If you lose every device
                and your recovery code, nobody can get your values back, not
                even whoever runs the server.
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
      ) : (
        <div data-testid="recovery-status">
          {passwordNeedsChange ? (
            <Alert
              className="mt-6 border-destructive/30 bg-destructive/10"
              data-testid="weak-password-notice"
            >
              <AlertTitle>Change your encryption password</AlertTitle>
              <AlertDescription>
                <p>
                  It is shorter or more common than DotRelay now allows. Anyone
                  holding the server's database can try to guess it offline, so
                  choose at least {ENCRYPTION_PASSWORD_MIN_LENGTH} characters
                  that aren't a common word.
                </p>
                <Button
                  className="mt-2"
                  data-testid="change-weak-password"
                  disabled={recoveryBusy}
                  onClick={() => onAddPasswordOpen(true)}
                  size="sm"
                  variant="outline"
                >
                  Change encryption password
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>
                <span className="flex items-center gap-2">
                  <KeyRound
                    aria-hidden="true"
                    className="size-4 text-primary"
                  />
                  Account recovery status
                </span>
              </CardTitle>
              <CardDescription>
                This browser can open your account's encryption key. Keep your
                recovery code safe for a new device or cleared browser storage.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table aria-label="Recovery methods">
                <TableHeader>
                  <TableRow>
                    <TableHead>Method</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow>
                    <TableCell className="font-medium">Recovery code</TableCell>
                    <TableCell>
                      <Badge
                        className={cn(
                          !recoveryWrappers.some(
                            (wrapper) => wrapper.type === "recovery-code",
                          ) && "text-muted-foreground",
                        )}
                        variant="outline"
                      >
                        {recoveryWrappers.some(
                          (wrapper) => wrapper.type === "recovery-code",
                        )
                          ? `Active since ${recoveryFormatDate(
                              recoveryWrappers.find(
                                (wrapper) => wrapper.type === "recovery-code",
                              )?.createdAt,
                            )}`
                          : "Not set up"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Button
                        data-testid="rotate-recovery-code"
                        disabled={recoveryBusy}
                        size="sm"
                        variant="outline"
                        onClick={() => onRotateRecoveryCode()}
                      >
                        Rotate code
                      </Button>
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="font-medium">
                      Encryption password
                    </TableCell>
                    <TableCell>
                      <Badge
                        className={
                          !recoveryWrappers.some(
                            (wrapper) => wrapper.type === "password",
                          )
                            ? "text-muted-foreground"
                            : undefined
                        }
                        variant="outline"
                      >
                        {recoveryWrappers.some(
                          (wrapper) => wrapper.type === "password",
                        )
                          ? "Active"
                          : "Not set up"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {recoveryWrappers.some(
                        (wrapper) => wrapper.type === "password",
                      ) ? (
                        <div className="flex flex-wrap gap-2">
                          <Button
                            data-testid="change-encryption-password"
                            disabled={recoveryBusy}
                            size="sm"
                            variant="outline"
                            onClick={() => onAddPasswordOpen(true)}
                          >
                            Change
                          </Button>
                          <Button
                            data-testid="remove-encryption-password"
                            disabled={recoveryBusy}
                            size="sm"
                            variant="destructive"
                            onClick={() => onRemovePasswordDialogOpen(true)}
                          >
                            Remove
                          </Button>
                        </div>
                      ) : (
                        <Button
                          data-testid="add-encryption-password"
                          disabled={recoveryBusy}
                          size="sm"
                          variant="outline"
                          onClick={() => onAddPasswordOpen(true)}
                        >
                          Add password
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="font-medium">Passkey</TableCell>
                    <TableCell>
                      <Badge
                        className={
                          !recoveryWrappers.some(
                            (wrapper) => wrapper.type === "passkey-prf",
                          )
                            ? "text-muted-foreground"
                            : undefined
                        }
                        variant="outline"
                      >
                        {recoveryWrappers.some(
                          (wrapper) => wrapper.type === "passkey-prf",
                        )
                          ? passkeyAvailable
                            ? "Active"
                            : "Active, but this browser can't use it"
                          : "Not set up"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {recoveryWrappers.some(
                        (wrapper) => wrapper.type === "passkey-prf",
                      ) ? (
                        <Button
                          data-testid="remove-passkey"
                          disabled={recoveryBusy}
                          size="sm"
                          variant="destructive"
                          onClick={() => onRemovePasskeyDialogOpen(true)}
                        >
                          Remove
                        </Button>
                      ) : (
                        <Button
                          data-testid="add-passkey"
                          disabled={recoveryBusy || !passkeyAvailable}
                          size="sm"
                          variant="outline"
                          onClick={() => onAddPasskey()}
                        >
                          Add passkey
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </CardContent>
            {addPasswordOpen ? (
              <CardContent className="space-y-2 border-t">
                <Label htmlFor="add-encryption-password">
                  New encryption password
                </Label>
                <Input
                  aria-describedby="add-encryption-password-advice"
                  autoComplete="new-password"
                  data-testid="add-encryption-password-input"
                  id="add-encryption-password"
                  onChange={(event) => onAddPassword(event.target.value)}
                  type="password"
                  value={addPassword}
                />
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="add-encryption-password-advice"
                  id="add-encryption-password-advice"
                >
                  {addPassword.length > 0 && newPasswordProblem !== null
                    ? encryptionPasswordAdvice(newPasswordProblem)
                    : `At least ${ENCRYPTION_PASSWORD_MIN_LENGTH} characters, not built on a common word. The server's operator could try to guess it offline, so make it hard to guess.`}
                </p>
                <div className="flex gap-2">
                  <Button
                    data-testid="add-encryption-password-confirm"
                    disabled={recoveryBusy || newPasswordProblem !== null}
                    onClick={() => onAddEncryptionPassword()}
                  >
                    {recoveryBusy
                      ? "Saving…"
                      : recoveryWrappers.some(
                            (wrapper) => wrapper.type === "password",
                          )
                        ? "Change password"
                        : "Add password"}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      onAddPassword("");
                      onAddPasswordOpen(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </CardContent>
            ) : null}
          </Card>
          <Card className="mt-4">
            <CardHeader>
              <CardTitle>
                <span className="flex items-center gap-2">
                  <MonitorSmartphone aria-hidden="true" className="size-4" />
                  Send the key to another device
                </span>
              </CardTitle>
              <CardDescription>
                Unlock another of your devices without a recovery code. You get
                a one-time transfer code to enter on that device. It expires
                after a few minutes.
              </CardDescription>
            </CardHeader>
            {sentTransfer &&
            /^[0-9a-f]{32,128}$/.test(sentTransfer.transferId) ? (
              <CardContent className="space-y-3">
                <div
                  className="rounded-lg border border-primary/25 bg-primary/5 p-3"
                  role="status"
                >
                  <p className="text-sm font-medium">Transfer code</p>
                  <p className="mt-1">
                    <InlineCommand value={sentTransfer.transferCode} />
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Sealed for {sentTransfer.recipientDeviceId}. Redeemable
                    until {new Date(sentTransfer.expiresAt).toLocaleString()}.
                    The code ends with this account's fingerprint, which the
                    receiving device checks. On the receiving device, paste the
                    whole code into Recovery and choose From another device. On
                    that device's CLI, run{" "}
                    <InlineCommand
                      value={`dotrelay device recover --transfer ${sentTransfer.transferCode}`}
                    />
                    .
                  </p>
                </div>
              </CardContent>
            ) : null}
            {peerDevices && peerDevices.length > 0 ? (
              <CardContent className="space-y-2">
                <Label htmlFor="transfer-target">
                  Device to receive the key
                </Label>
                <select
                  className="flex h-9 w-full rounded-lg border border-input bg-input/30 px-3 text-sm outline-none"
                  disabled={recoveryBusy}
                  id="transfer-target"
                  onChange={(event) => onTransferTarget(event.target.value)}
                  value={transferTarget ?? ""}
                >
                  <option value="" disabled>
                    Choose a device
                  </option>
                  {peerDevices.map((peer) => (
                    <option key={peer.id} value={peer.id}>
                      {peer.name ??
                        peer.clientSummary ??
                        peer.id.slice(0, 8).toUpperCase()}
                    </option>
                  ))}
                </select>
                {transferTarget !== null ? (
                  <div
                    className="space-y-1 text-xs"
                    data-testid="transfer-target-fingerprint"
                  >
                    <Label htmlFor="transfer-fingerprint">
                      Key fingerprint shown on that device
                    </Label>
                    <p className="text-muted-foreground">
                      On the receiving device, open Recovery (or run{" "}
                      <code>dotrelay device list</code>) and type the key
                      fingerprint it shows. The key is sent only if it matches
                      the device the server reports. A device that isn't in your
                      signed device list yet is added once it matches.
                    </p>
                    <Input
                      autoComplete="off"
                      data-testid="transfer-fingerprint-input"
                      disabled={recoveryBusy}
                      id="transfer-fingerprint"
                      onChange={(event) =>
                        onTransferFingerprintInput?.(event.target.value)
                      }
                      placeholder="xxxxxxxx xxxxxxxx xxxxxxxx xxxxxxxx xxxxxxxx"
                      spellCheck={false}
                      value={transferFingerprintInput}
                    />
                  </div>
                ) : null}
                <Button
                  data-testid="send-transfer-confirm"
                  disabled={recoveryBusy || transferTarget === null}
                  size="sm"
                  variant="outline"
                  onClick={() => onSendTransfer()}
                >
                  {recoveryBusy ? "Sending…" : "Create transfer"}
                </Button>
              </CardContent>
            ) : (
              <CardContent className="text-sm text-muted-foreground">
                No other devices are enrolled on this account yet.
              </CardContent>
            )}
          </Card>
          <Card className="mt-4">
            <CardHeader>
              <CardTitle>If you lose everything</CardTitle>
              <CardDescription>
                Only your devices can decrypt your values. Signing in with
                GitHub doesn&apos;t, and neither the server nor anyone with its
                database can. So if you lose every device and your recovery
                code, nobody can get your values back. A password or passkey
                only works in a browser that&apos;s already set up.
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
      )}
    </section>
  );
};

export type RecoveryCodeDialogProps = Readonly<{
  readonly code: string | null;
  readonly note: string | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onDismiss: () => void;
}>;

export const RecoveryCodeDialog = ({
  code,
  note,
  error,
  busy,
  onConfirm,
  onDismiss,
}: RecoveryCodeDialogProps) => {
  const [confirmation, setConfirmation] = useState("");
  const confirmationMatches =
    code !== null &&
    normalizeRecoveryCode(confirmation) === normalizeRecoveryCode(code);
  const confirmationMismatch =
    !confirmationMatches &&
    normalizeRecoveryCode(confirmation).length >=
      normalizeRecoveryCode(code ?? "").length;
  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) return;
        onDismiss();
      }}
      open={code !== null}
    >
      <DialogContent data-testid="recovery-code-dialog" role="alertdialog">
        <DialogHeader>
          <DialogTitle>Save this recovery code</DialogTitle>
          <DialogDescription>
            {note ??
              "This code unlocks the account's key if every device is lost."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Label>Your recovery code</Label>
          <CopyableCommand
            copyLabel="Copy recovery code"
            data-testid="recovery-code-value"
            value={code ?? ""}
          />
          <p className="text-sm text-muted-foreground">
            Keep it somewhere safe, like a password manager. DotRelay doesn't
            keep a copy, so if you lose it and every device, nobody can get your
            values back.
          </p>
          <div className="space-y-2">
            <Label htmlFor="recovery-code-confirmation">
              Paste or type the code from where you saved it
            </Label>
            <Input
              autoComplete="off"
              data-testid="recovery-code-confirmation"
              id="recovery-code-confirmation"
              onChange={(event) => setConfirmation(event.target.value)}
              spellCheck={false}
              value={confirmation}
              aria-invalid={confirmationMismatch || undefined}
              aria-describedby={
                confirmationMismatch
                  ? "recovery-code-confirmation-mismatch"
                  : undefined
              }
            />
            {confirmationMismatch ? (
              <p
                className="text-sm text-destructive"
                id="recovery-code-confirmation-mismatch"
              >
                That doesn't match the code above. Check it against where you
                saved it.
              </p>
            ) : null}
          </div>
          {error ? (
            <Alert role="alert">
              <AlertTitle>This isn't finished yet</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            data-testid="recovery-code-saved"
            disabled={busy || !confirmationMatches}
            onClick={() => {
              onConfirm();
            }}
          >
            {busy ? "Saving…" : "I saved it"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export type RemovePasswordDialogProps = Readonly<{
  readonly open: boolean;
  readonly busy: boolean;
  readonly onDialogOpen: (open: boolean) => void;
  readonly onConfirm: () => void;
}>;

export const RemovePasswordDialog = ({
  open,
  busy,
  onDialogOpen,
  onConfirm,
}: RemovePasswordDialogProps) => (
  <Dialog onOpenChange={(open) => onDialogOpen(open)} open={open}>
    <DialogContent data-testid="remove-password-dialog" role="alertdialog">
      <DialogHeader>
        <DialogTitle>Remove the encryption password?</DialogTitle>
        <DialogDescription>
          The account keeps at least one recovery method, so removing the
          password is refused if it is the last one. Your recovery code stays in
          place either way.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button
          data-testid="remove-password-confirm"
          disabled={busy}
          variant="destructive"
          onClick={() => onConfirm()}
        >
          {busy ? "Removing…" : "Remove password"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
);

export type RemovePasskeyDialogProps = Readonly<{
  readonly open: boolean;
  readonly busy: boolean;
  readonly onDialogOpen: (open: boolean) => void;
  readonly onConfirm: () => void;
}>;

export const RemovePasskeyDialog = ({
  open,
  busy,
  onDialogOpen,
  onConfirm,
}: RemovePasskeyDialogProps) => (
  <Dialog onOpenChange={(open) => onDialogOpen(open)} open={open}>
    <DialogContent data-testid="remove-passkey-dialog" role="alertdialog">
      <DialogHeader>
        <DialogTitle>Remove the passkey?</DialogTitle>
        <DialogDescription>
          The passkey will stop unlocking this account. Your recovery code stays
          in place, and the account always keeps at least one recovery method.
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button
          data-testid="remove-passkey-confirm"
          disabled={busy}
          variant="destructive"
          onClick={() => onConfirm()}
        >
          {busy ? "Removing…" : "Remove passkey"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
);
