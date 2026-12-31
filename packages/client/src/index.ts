export type { SyncPageWire } from "@dotrelay/contracts";
export {
  ACCOUNT_KEY_ENVELOPE_KIND,
  ACCOUNT_KEY_TRANSFER_KIND,
  ACCOUNT_KEY_WRAPPER_FORMAT_VERSION,
  ACCOUNT_KEY_WRAPPER_KIND,
  type AccountKeyEnvelope,
  type AccountKeyEnvelopeInput,
  type AccountKeyTransfer,
  type AccountKeyTransferInput,
  type AccountKeyWrapper,
  type AccountKeyWrapperInput,
  createAccountKeyEnvelope,
  createAccountKeyTransfer,
  createAccountKeyWrapper,
  DEFAULT_PASSWORD_KDF,
  decodeRecoveryCode,
  encodeRecoveryCode,
  normalizeRecoveryCode,
  generateAccountMasterKey,
  generateRecoveryCode,
  KDF_ARGON2ID,
  KEY_ENVELOPE_TYPE,
  type KeyEnvelopeType,
  openAccountKeyEnvelope,
  openAccountKeyTransfer,
  openAccountKeyTransferWithRoster,
  type PasswordKdfParameters,
  parseAccountKeyEnvelope,
  parseAccountKeyTransfer,
  parseAccountKeyWrapper,
  type UnwrapAccountKeyWrapperInput,
  unwrapAccountKeyWrapper,
  WRAPPER_TYPE,
  type WrapperType,
} from "./account";
export type {
  Argon2KdfParams,
  Argon2WorkerReply,
  Argon2WorkerRequest,
} from "./account/argon2-worker";
export {
  authenticatedCreatorKeys,
  deviceHistorySigningKeys,
  openOwnedUserValueKey,
  USER_VALUE_KEY_GENERATION,
} from "./account/user-value-key";
export {
  ENCRYPTION_PASSWORD_MAX_LENGTH,
  ENCRYPTION_PASSWORD_MIN_LENGTH,
  type EncryptionPasswordProblem,
  encryptionPasswordAdvice,
  encryptionPasswordProblem,
} from "./account/password-policy";
export {
  type AccountKeyTrustedKeys,
  type AccountKeyVerificationContext,
  AccountKeyVerificationError,
  verifyAccountKeyEnvelope,
  verifyAccountKeyTransfer,
  verifyAccountKeyWrapper,
} from "./account/verification";
export {
  createPasskeyWithPrf,
  extractPasskeyPrfOutput,
  type PasskeyCredential,
  PasskeyPrfError,
  type PasskeyPrfErrorCode,
  type PasskeyPrfPlatform,
  type PrfAuthenticationOutput,
  type PrfEvaluationResults,
  type PrfRegistrationOutput,
  passkeyPrfSupported,
  runPasskeyAssertion,
} from "./account/webauthn-prf";
export * from "./contracts";
export {
  createDeviceBootstrap,
  type DeviceBootstrap,
} from "./device/bootstrap";
export {
  createDeviceProofSession,
  type DeviceProofExchange,
  DeviceProofError,
  type DeviceProofSession,
  type DeviceProofSigner,
  deviceProofSignerFromBundle,
  sendWithDeviceProof,
} from "./device/proof";
export {
  createDevicePrivateBundle,
  type DeviceKeyMaterial,
  type DevicePrivateBundle,
  encodeDevicePrivateBundle,
  loadDeviceKeyMaterial,
  parseDevicePrivateBundle,
} from "./device/bundle";
export {
  createDeviceCertificate,
  createDeviceEnrollmentApproval,
  createDeviceEnrollmentRequest,
  type DeviceEnrollmentApproval,
  type DeviceEnrollmentRequest,
  type DeviceEnrollmentTranscript,
  parseDeviceEnrollmentTranscript,
  verifyDeviceEnrollmentApproval,
} from "./device/enrollment";
export {
  createProjectEpochGrantBootstrap,
  openProjectEpochGrant,
  type ProjectEpochGrantBootstrap,
  type ProjectEpochGrantExpectation,
  type ProjectEpochGrantVerification,
  ProjectEpochGrantVerificationError,
} from "./device/grant-bootstrap";
export {
  createMembershipProvisioning,
  type MembershipProvisioningPlan,
} from "./device/membership-provisioning";
export {
  assertRevealBoundary,
  type CorrelationId,
  createCorrelationId,
  createDiagnosticEvent,
  createExplicitCrashReport,
  createInMemoryDiagnosticSink,
  createLocalDiagnosticStore,
  createPrivateTrace,
  DIAGNOSTIC_FIELD_ALLOWLIST,
  DIAGNOSTIC_RETENTION_MS,
  DIAGNOSTIC_SCHEMA_VERSION,
  DiagnosticBoundaryError,
  type DiagnosticEvent,
  type DiagnosticEventName,
  type DiagnosticFieldName,
  type DiagnosticOutcome,
  type DiagnosticProblemCode,
  type DiagnosticSink,
  type ExplicitCrashReport,
  type LocalDiagnosticStore,
  MAX_DIAGNOSTIC_ENTRIES,
  metricDimensionsFromEvent,
  OPTIONAL_TRACE_RETENTION_MS,
  type PrivateDiagnosticTrace,
  type RevealBoundary,
  redactDiagnosticEvent,
  SAFE_METRIC_DIMENSIONS,
  serializeDiagnosticEvent,
} from "./diagnostics/event";
export {
  type BrowserDeviceStorage,
  type BrowserDeviceStorageProbe,
  createBrowserDeviceStorage,
  createIndexedDbDeviceRecordStore,
  createMemoryDeviceRecordStore,
  probeBrowserDeviceStorage,
  resetMemoryDeviceRecordStore,
} from "./storage/browser";
export {
  type CliDeviceStorage,
  createCliDeviceStorage,
  createMemoryCredentialStore,
  resetMemoryCredentialStore,
} from "./storage/cli";
export {
  type BrowserProfilePinStore,
  createBrowserProfilePinStore,
  type ProfilePinRecordStore,
  profilePinKey,
  resetMemoryProfilePinStore,
} from "./storage/profile-pin";
export {
  type CredentialStore,
  credentialAccount,
  type DeviceRecordStore,
  type DeviceStorageScope,
  DOTRELAY_CREDENTIAL_SERVICE,
  type EncryptedDeviceRecord,
  scopeKey,
  zeroize,
} from "./storage/types";
export {
  createWrappingKey,
  exportWrappingKeyMaterial,
  importWrappingKeyMaterial,
  unwrapBytes,
  wipeWrappingKey,
  wrapBytes,
  wrappingAssociatedData,
} from "./storage/wrapping";
export {
  applyBaselineResolution,
  type BaselineConflict,
  type BaselineConflictKind,
  type BaselineReconciliation,
  type BaselineResolution,
  changedVariableIdsSinceBaseline,
  type ReconciledVariable,
  reconcilePublicationBaseline,
  withResolvedConflicts,
} from "./sync/baseline";
export {
  ACCOUNT_SIGNING_KEY_INFO,
  type AccountSigningKey,
  accountFingerprint,
  deriveAccountSigningKey,
  deviceKeyFingerprint,
  formatAccountKeyTransferCode,
  parseAccountKeyTransferCode,
  sameFingerprint,
} from "./account/account-identity";
export {
  ACCOUNT_DEVICE_ROSTER_KIND,
  type AccountDeviceRoster,
  AccountRosterError,
  createAccountDeviceRoster,
  readAccountDeviceRoster,
  type RosterDevice,
  verifyAccountDeviceRoster,
} from "./account/roster";
export {
  type AccountTrustPin,
  type AccountTrustPins,
  type AccountTrustResolution,
  type AccountTrustStatus,
  confirmTeammateIdentity,
  type DeviceKeyClaim,
  type DeviceTrustDecision,
  type DeviceTrustPurpose,
  decideDeviceTrust,
  emptyAccountTrustPins,
  isBlockingStatus,
  type OwnDeviceReport,
  type ProjectEpochPin,
  parseAccountTrustPins,
  planOwnRoster,
  resolveAccountTrust,
  serializeAccountTrustPins,
  type UserAccountTrust,
} from "./trust/account-trust";
export {
  assertPinnedProjectEpochKeys,
  assertProjectEpochCurrent,
  highestProjectEpoch,
  ProjectEpochTrustError,
  pinProjectEpochKeys,
  projectEpochKeyCommitment,
  recordProjectEpoch,
} from "./trust/project-epochs";
export {
  createProjectEpochKeyLink,
  createProjectEpochKeyLinkBackfill,
  missingProjectEpochKeyLinks,
  openProjectEpochKeyChain,
  openProjectEpochKeyLink,
  PROJECT_EPOCH_KEY_LINK_KIND,
  type ProjectEpochKeyChain,
  type ProjectEpochKeyChainBreak,
  type ProjectEpochKeyLink,
  type ProjectEpochKeyLinkContext,
  ProjectEpochKeyLinkError,
  readProjectEpochKeyLinkEpochs,
} from "./sync/epoch-key-chain";
export {
  createEpochRotationArtifacts,
  type EpochRotationArtifacts,
  type EpochRotationInput,
} from "./sync/epoch-rotation";
export {
  type ManifestCounts,
  manifestCountsFromDescriptor,
  validateManifestDescriptor,
  validateRevisionManifest,
} from "./sync/manifest";
export {
  assertPublicationAccepted,
  changedVariableIdsFromRevision,
  changedVariableIdsFromSyncPage,
  createPublicationArtifacts,
  type DecodedVariable,
  decodeSyncManifest,
  decodeSyncVariables,
  isRollbackRevision,
  MAX_REVISION_CLOCK_SKEW_MS,
  MAX_REVISION_VARIABLES,
  type MembershipPeriod,
  openLane,
  type PublicationArtifacts,
  type PublicationContext,
  type PublicationMutationKind,
  type PublicationReview,
  PublicationTooLargeError,
  type PublicationVariable,
  type RevisionSigningTrust,
  type RevisionSigningTrustEntry,
  revisionAuthoredAtNotBeforeMs,
  reviewPublication,
  type SharedValueKeyRing,
  type SharedValueSecrets,
  type StagedPublicationObject,
  type SyncDecodeOptions,
  type SyncManifestDecode,
  type SyncPageContext,
  type SyncPageVerificationOptions,
  UnreadableLaneError,
  type UnreadableLaneKind,
  type UnreadableLaneReason,
  validatePublicationVariables,
  validateRollbackRevision,
  verifySyncPage,
} from "./sync/publication";
export {
  PartialPublicationError,
  planRevisions,
  publishVariables,
} from "./sync/publish";
export {
  createVerifiedEnvironmentSession,
  ownSigningTrust,
  type TrustedHistory,
  type VerifiedEnvironmentSession,
} from "./sync/session";
export {
  type BeginInput,
  type BeginResult,
  type CancelInput,
  createProtocolTransport,
  type EpochRotateInput,
  type EpochRotateResult,
  type EpochRotationTransportRequest,
  type FinalizeInput,
  type FinalizeResult,
  type ProtocolTransport,
  ProtocolTransportError,
  type StageInput,
  type SyncInput,
} from "./sync/transport";
export {
  type ClientCryptoState,
  type ClientTrustPhase,
  createClientCryptoState,
  type KeyGenerationTransition,
  validateKeyGenerationTransition,
} from "./trust/state";
export {
  isSignedByTrustedKey,
  ProtocolVerificationError,
  verifySignedProtocolObject,
} from "./trust/verify";
export { type InlineValueHunk, splitInlineValueDiff } from "./values/diff";
export {
  absentUserDefinedValue,
  classifyUserDefinedValue,
  emptyUserDefinedValue,
  isRevealPermitted,
  presentUserDefinedValue,
  type UserDefinedValueState,
} from "./values/state";

export {
  recoveryAuthorizationKey,
  recoveryAuthorizationPublicKey,
} from "./account/recovery-authorization";
export { prepareDeviceRecovery } from "./device/recovery";

export {
  finalizePublication,
  PublicationUncertainError,
  PublicationTerminalError,
  PublicationJournalError,
} from "./sync/publication-recovery";
