import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiScopeChangeReason,
  type NimiShellElement,
} from "@nimiplatform/app-shell";
import { isNimiStorageNotFoundError } from "@nimiplatform/sdk/app";
import type { NimiJsonValue } from "@nimiplatform/sdk/contracts";
import type { Cycle } from "../data/ICycle";
import { storage } from "../data/Storage";
import {
  guardNimiRuntime,
  isBlockedNimiResult,
  isNimiRuntimeBuild,
  isZhLocale,
} from "./env";
import { abortAllNimiWellnessStreams, emitWellnessPurge } from "./wellness";

export const PERI_BACKUP_JSON_PATH = "peri/v1/cycles.json";
export const PERI_BACKUP_ASSET_PATH = "peri/v1/cycles-payload.json";
/** Keep direct JSON writes comfortably under Runtime's 256 KiB single-doc limit. */
export const INLINE_JSON_LIMIT_BYTES = 200 * 1024;

export type NimiBackupStatus =
  "idle" | "backing-up" | "restoring" | "confirmed" | "error";

export type ScopeLossKind =
  "transient-disconnect" | "manual-disconnect" | "sign-out-or-revoked";

export interface PeriBackupData {
  readonly cycles: Cycle[];
  readonly maxNumberOfDisplayedCycles: number;
  readonly theme?: string;
  readonly language?: string;
}

export interface PeriBackupSummary {
  readonly cycleCount: number;
  readonly maxNumberOfDisplayedCycles: number;
}

export interface PeriBackupPayload {
  readonly format: "peri.nimi-backup/v1";
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly updatedAt: string;
  readonly clientId: string;
  readonly summary: PeriBackupSummary;
  readonly data: PeriBackupData;
}

interface PeriBackupPointer {
  readonly format: "peri.nimi-backup-pointer/v1";
  readonly schemaVersion: 1;
  readonly revision: number;
  readonly updatedAt: string;
  readonly clientId: string;
  readonly summary: PeriBackupSummary;
  readonly assetPath: string;
  readonly assetSha256: string;
  readonly sizeBytes: number;
}

export interface NimiSyncSnapshot {
  readonly nimiMode: boolean;
  readonly connected: boolean;
  readonly status: NimiBackupStatus;
  readonly accountLabel: string | null;
  readonly accountKey: string | null;
  readonly viewKey: string | null;
  readonly revision: number;
  readonly lastConfirmedAt: string | null;
  readonly remoteSummary: PeriBackupSummary | null;
  readonly lastError: string | null;
  readonly revoked: boolean;
}

export type PeriSessionPartitionEvent =
  | {
      readonly kind: "account-connected";
      readonly accountKey: string;
      readonly viewKey: string;
      readonly switchedAccount: boolean;
    }
  | {
      readonly kind: "account-cleared";
      readonly reason: "sign-out-or-revoked" | "manual-disconnect";
    };

export interface PeriAppStateBridge {
  readonly getState: () => PeriBackupData;
  readonly applyState: (data: PeriBackupData) => Promise<void> | void;
  readonly onSessionPartitionChange?: (
    event: PeriSessionPartitionEvent,
  ) => Promise<void> | void;
}

export type BackupActionResult = "backed-up" | "connection-required" | "error";
export type RestoreActionResult =
  "restored" | "empty" | "connection-required" | "error";

type RuntimeStorage = NimiAppScope["client"]["storage"];
type SnapshotListener = (snapshot: NimiSyncSnapshot) => void;

function randomClientId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `peri-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export async function computePrefixedSha256(
  bytes: Uint8Array,
): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex}`;
}

async function readAssetText(
  assets: RuntimeStorage["assets"],
  relativePath: string,
): Promise<{ text: string; bytes: Uint8Array }> {
  const readResult = await assets.read({ relativePath });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of readResult.body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), bytes: merged };
}

function isValidCycle(value: unknown): value is Cycle {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Cycle>;
  return (
    typeof item.cycleLength === "number" &&
    Number.isFinite(item.cycleLength) &&
    typeof item.periodLength === "number" &&
    Number.isFinite(item.periodLength) &&
    typeof item.startDate === "string" &&
    item.startDate.trim().length > 0
  );
}

function isValidBackupPayload(value: unknown): value is PeriBackupPayload {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<PeriBackupPayload>;
  return (
    obj.format === "peri.nimi-backup/v1" &&
    obj.schemaVersion === 1 &&
    typeof obj.revision === "number" &&
    typeof obj.updatedAt === "string" &&
    Boolean(obj.data) &&
    Array.isArray(obj.data?.cycles) &&
    obj.data.cycles.every(isValidCycle)
  );
}

function isValidBackupPointer(value: unknown): value is PeriBackupPointer {
  if (!value || typeof value !== "object") return false;
  const obj = value as Partial<PeriBackupPointer>;
  return (
    obj.format === "peri.nimi-backup-pointer/v1" &&
    obj.schemaVersion === 1 &&
    typeof obj.assetPath === "string" &&
    typeof obj.assetSha256 === "string"
  );
}

export async function readPeriBackup(
  storageApi: Pick<RuntimeStorage, "readJson" | "assets">,
): Promise<PeriBackupPayload | null> {
  let doc: { readonly value: unknown };
  try {
    doc = await storageApi.readJson(PERI_BACKUP_JSON_PATH);
  } catch (error) {
    if (isNimiStorageNotFoundError(error)) return null;
    throw error;
  }

  if (isValidBackupPayload(doc.value)) {
    return doc.value;
  }

  if (isValidBackupPointer(doc.value)) {
    const pointer = doc.value;
    const { text, bytes } = await readAssetText(
      storageApi.assets,
      pointer.assetPath,
    );
    const actualSha = await computePrefixedSha256(bytes);
    if (actualSha !== pointer.assetSha256) {
      throw new Error(
        `Nimi PC health backup integrity check failed: expected ${pointer.assetSha256}, got ${actualSha}`,
      );
    }
    const parsed = JSON.parse(text) as unknown;
    if (!isValidBackupPayload(parsed)) {
      throw new Error("Corrupted Nimi PC health backup asset payload.");
    }
    return parsed;
  }

  return null;
}

export async function writePeriBackup(
  storageApi: Pick<RuntimeStorage, "writeJson" | "assets">,
  payload: PeriBackupPayload,
): Promise<{
  readonly storedVia: "json" | "assets";
  readonly sizeBytes: number;
}> {
  const serialized = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(serialized);

  if (bytes.byteLength <= INLINE_JSON_LIMIT_BYTES) {
    await storageApi.writeJson(
      PERI_BACKUP_JSON_PATH,
      payload as unknown as NimiJsonValue,
    );
    return { storedVia: "json", sizeBytes: bytes.byteLength };
  }

  const sha256 = await computePrefixedSha256(bytes);
  const record = await storageApi.assets.write({
    relativePath: PERI_BACKUP_ASSET_PATH,
    body: bytes,
    mediaType: "application/json",
    overwrite: true,
  });
  if (record.sha256 !== sha256) {
    throw new Error(
      `Nimi PC health backup verification failed: expected ${sha256}, got ${record.sha256}`,
    );
  }
  const pointer: PeriBackupPointer = {
    format: "peri.nimi-backup-pointer/v1",
    schemaVersion: 1,
    revision: payload.revision,
    updatedAt: payload.updatedAt,
    clientId: payload.clientId,
    summary: payload.summary,
    assetPath: PERI_BACKUP_ASSET_PATH,
    assetSha256: sha256,
    sizeBytes: bytes.byteLength,
  };
  await storageApi.writeJson(
    PERI_BACKUP_JSON_PATH,
    pointer as unknown as NimiJsonValue,
  );
  return { storedVia: "assets", sizeBytes: bytes.byteLength };
}

export function summarizePeriData(data: PeriBackupData): PeriBackupSummary {
  return {
    cycleCount: data.cycles.length,
    maxNumberOfDisplayedCycles: data.maxNumberOfDisplayedCycles,
  };
}

export function classifyScopeLoss(detail?: {
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason;
}): ScopeLossKind {
  if (
    detail?.reason === "signed-out" ||
    detail?.reason === "revoked" ||
    detail?.reason === "session-changed"
  ) {
    return "sign-out-or-revoked";
  }
  if (detail?.reason === "manual-disconnect") {
    return "manual-disconnect";
  }
  if (detail?.retained === true || detail?.reason === "transient-disconnect") {
    return "transient-disconnect";
  }
  if (detail?.retained === false) {
    return "sign-out-or-revoked";
  }
  return "transient-disconnect";
}

/** All 6 `@nimiplatform/app-shell@0.27.0` revocation / pause reason codes. */
export const NIMI_REVOCATION_REASON_CODES = new Set<string>([
  "RUNTIME_CLIENT_SOURCE_PAUSED",
  "RUNTIME_CLIENT_NOT_ADMITTED",
  "SOURCE_NOT_ALLOWED",
  "RUNTIME_CLIENT_CONTEXT_INVALID",
  "PRIMARY_RUNTIME_BINDING_CHANGED",
  "RUNTIME_CLIENT_SOURCE_CHANGED",
]);

export function isSnapshotRevoked(
  snapshot: NimiAppSessionSnapshot | null | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.pendingRevocation === true) return true;
  const reasonCode = snapshot.issue?.reasonCode;
  return (
    typeof reasonCode === "string" &&
    NIMI_REVOCATION_REASON_CODES.has(reasonCode)
  );
}

/**
 * Resolves the stable session view key with `ev.detail.viewKey` ->
 * `snapshot.webView.viewKey` -> `scope.viewKey` precedence so transient
 * reconnects and Desktop (`webView === null`) transitions stay consistent.
 */
export function resolveStableViewKey(
  snapshot: NimiAppSessionSnapshot | null | undefined,
  scope: NimiAppScope | null | undefined,
  eventViewKey?: string | null,
): string | null {
  if (typeof eventViewKey === "string" && eventViewKey.trim().length > 0) {
    return eventViewKey;
  }
  const webViewKey = snapshot?.webView?.viewKey;
  if (typeof webViewKey === "string" && webViewKey.trim().length > 0) {
    return webViewKey;
  }
  const scopeKey = scope?.viewKey;
  if (typeof scopeKey === "string" && scopeKey.trim().length > 0) {
    return scopeKey;
  }
  return null;
}

/**
 * Resolves a stable account partition key (`account:<accountId>` when signed in
 * with a verified accountId, falling back to the stable `viewKey`).
 */
export function resolveAccountKey(
  snapshot: NimiAppSessionSnapshot | null | undefined,
  stableViewKey: string | null,
): string | null {
  if (snapshot?.identity?.status === "signed-in") {
    const accountId = snapshot.identity.user?.accountId;
    if (typeof accountId === "string" && accountId.trim().length > 0) {
      return `account:${accountId}`;
    }
  }
  return stableViewKey;
}

function resolveAccountLabel(
  snapshot: NimiAppSessionSnapshot | null,
): string | null {
  if (!snapshot) return null;
  if (snapshot.identity.status === "signed-in" && snapshot.identity.user) {
    return (
      snapshot.identity.user.displayName ||
      snapshot.identity.user.handle ||
      null
    );
  }
  return null;
}

// ── On-Demand Private Health Backup & Session Lifecycle Controller ───────────

export class NimiPeriSyncController {
  private readonly listeners = new Set<SnapshotListener>();
  private readonly clientId = randomClientId();
  private started = false;
  private shell: NimiShellElement | null = null;
  private activeScope: NimiAppScope | null = null;
  private activeViewKey: string | null = null;
  private activeAccountKey: string | null = null;
  private bridge: PeriAppStateBridge | null = null;
  private cleanupShellListeners: (() => void) | null = null;
  private state: NimiSyncSnapshot;

  constructor() {
    this.state = {
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      status: "idle",
      accountLabel: null,
      accountKey: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      lastError: null,
      revoked: false,
    };
  }

  getSnapshot(): NimiSyncSnapshot {
    return this.state;
  }

  getActiveAccountKey(): string | null {
    return this.activeAccountKey;
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  bindAppBridge(bridge: PeriAppStateBridge | null): void {
    this.bridge = bridge;
  }

  private setState(patch: Partial<NimiSyncSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Ignore subscriber error.
      }
    }
  }

  private hasRuntimeOrBackupState(): boolean {
    return (
      this.activeScope !== null ||
      this.activeViewKey !== null ||
      this.activeAccountKey !== null ||
      this.state.connected ||
      this.state.accountKey !== null ||
      this.state.viewKey !== null ||
      this.state.revision > 0 ||
      this.state.lastConfirmedAt !== null ||
      this.state.remoteSummary !== null
    );
  }

  private hasCachedAccountState(): boolean {
    return this.hasRuntimeOrBackupState() || this.state.accountLabel !== null;
  }

  private isCrossAccountTransition(
    resolvedViewKey: string,
    resolvedAccountKey: string,
  ): boolean {
    if (
      this.activeAccountKey !== null &&
      this.activeAccountKey.startsWith("account:") &&
      resolvedAccountKey.startsWith("account:")
    ) {
      return this.activeAccountKey !== resolvedAccountKey;
    }
    return (
      (this.activeAccountKey !== null &&
        this.activeAccountKey !== resolvedAccountKey) ||
      (this.activeViewKey !== null && this.activeViewKey !== resolvedViewKey)
    );
  }

  private captureCurrentData(): PeriBackupData {
    if (!this.bridge) {
      return { cycles: [], maxNumberOfDisplayedCycles: 6 };
    }
    const raw = this.bridge.getState();
    return {
      cycles: raw.cycles.map((c) => ({ ...c })),
      maxNumberOfDisplayedCycles: raw.maxNumberOfDisplayedCycles,
      theme: raw.theme,
      language: raw.language,
    };
  }

  /**
   * Passive startup: observes `<nimi-shell>` without ever calling
   * `requireNimiRuntime` or opening Nimi Center.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    const nimiMode = isNimiRuntimeBuild();
    this.setState({ nimiMode });
    if (!nimiMode) return;

    const existingShell = getNimiShell();
    if (existingShell) {
      this.attachShell(existingShell);
      return;
    }

    void waitForNimiShell({ timeoutMs: 15_000 })
      .then((shell) => {
        if (!this.started) return;
        this.attachShell(shell);
      })
      .catch(() => {
        // Standalone mode outside Nimi Shell — stay quiet.
      });
  }

  stop(): void {
    this.started = false;
    this.cleanupShellListeners?.();
    this.cleanupShellListeners = null;
    this.shell = null;
    this.activeScope = null;
    this.activeViewKey = null;
    this.activeAccountKey = null;
    this.setState({
      connected: false,
      status: "idle",
      accountLabel: null,
      accountKey: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      lastError: null,
      revoked: false,
    });
  }

  /** Test seam & internal helper to bind a `<nimi-shell>` instance. */
  attachShell(shell: NimiShellElement): void {
    if (this.shell === shell) return;
    this.cleanupShellListeners?.();
    this.shell = shell;

    const onScopeChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          readonly scope: NimiAppScope | null;
          readonly viewKey: string | null;
          readonly retained?: boolean;
          readonly reason?: NimiScopeChangeReason;
        }>
      ).detail;
      const snapshot = shell.snapshot ?? null;
      if (isSnapshotRevoked(snapshot)) {
        if (this.hasCachedAccountState() || !this.state.revoked) {
          this.handleScopeLost("sign-out-or-revoked", "revoked");
        }
        return;
      }
      if (detail?.scope && !detail.scope.signal.aborted) {
        const stableViewKey =
          resolveStableViewKey(snapshot, detail.scope, detail.viewKey) ??
          detail.scope.viewKey;
        const accountKey =
          resolveAccountKey(snapshot, stableViewKey) ?? stableViewKey;
        this.handleScopeConnected(detail.scope, stableViewKey, accountKey);
      } else {
        const lossKind = classifyScopeLoss(detail);
        if (
          lossKind === "sign-out-or-revoked" &&
          detail?.reason === "revoked" &&
          this.state.revoked &&
          !this.hasCachedAccountState()
        ) {
          return;
        }
        this.handleScopeLost(lossKind, detail?.reason);
      }
    };

    const onRevoked = () => {
      if (this.state.revoked && !this.hasCachedAccountState()) {
        return;
      }
      this.handleScopeLost("sign-out-or-revoked", "revoked");
    };

    const onDisconnected = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          readonly manual?: boolean;
          readonly retained?: boolean;
        }>
      ).detail;
      if (detail?.retained === false) {
        if (detail.manual) {
          if (!this.hasRuntimeOrBackupState()) {
            return;
          }
          this.handleScopeLost("manual-disconnect", "manual-disconnect");
        } else {
          if (!this.hasCachedAccountState()) {
            return;
          }
          this.handleScopeLost("sign-out-or-revoked", "session-changed");
        }
      } else {
        this.handleScopeLost("transient-disconnect", "transient-disconnect");
      }
    };

    const onStateChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ readonly snapshot: NimiAppSessionSnapshot }>
      ).detail;
      const snapshot = detail?.snapshot ?? shell.snapshot ?? null;
      const hadAccountState = this.hasCachedAccountState();

      // 1. Check pendingRevocation and all 6 @nimiplatform/app-shell@0.27.0
      // revocation reason codes FIRST so revocation is never masked or cleared
      // by a revoked snapshot.
      if (isSnapshotRevoked(snapshot)) {
        if (hadAccountState || !this.state.revoked) {
          this.handleScopeLost("sign-out-or-revoked", "revoked");
        }
        return;
      }

      const runtimeReason =
        snapshot?.runtime?.status === "disconnected"
          ? snapshot.runtime.reason
          : undefined;

      // 2. Explicit signed-out (including nimi:state-change-only transitions
      // after manual-disconnect or revoked): clear revocation latch & private state.
      if (snapshot?.identity?.status === "signed-out") {
        if (runtimeReason === "signed-out") {
          if (hadAccountState || this.state.revoked) {
            this.handleScopeLost("sign-out-or-revoked", "signed-out");
          } else {
            void storage.account.clearAll();
          }
          return;
        }
        // Non-manual signed-out (e.g. same-tick nimi:state-change right after
        // nimi:revoked unexpectedSignOut): preserve revocation latch if already
        // revoked; otherwise purge any lingering private state.
        if (this.state.revoked) {
          if (hadAccountState) {
            this.handleScopeLost("sign-out-or-revoked", "revoked");
          }
          return;
        }
        if (hadAccountState) {
          this.handleScopeLost("sign-out-or-revoked", "signed-out");
          return;
        }
        void storage.account.clearAll();
        return;
      }

      // 3. Identity unavailable (e.g. Desktop session lost).
      if (snapshot?.identity?.status === "unavailable") {
        if (hadAccountState) {
          this.handleScopeLost("sign-out-or-revoked", "session-changed");
        }
        return;
      }

      // 4. Signed-in state: verify same-account consistency using verified
      // accountId and unified resolveStableViewKey (consistent across Desktop
      // webView: null and Hosted Web webView).
      if (snapshot?.identity?.status === "signed-in") {
        const nextScope =
          snapshot.runtime.status === "connected"
            ? snapshot.runtime.scope
            : snapshot.webView?.scope ?? null;
        const stableViewKey = resolveStableViewKey(snapshot, nextScope);
        const nextAccountKey = resolveAccountKey(snapshot, stableViewKey);

        if (
          this.activeAccountKey !== null &&
          nextAccountKey !== null &&
          this.activeAccountKey.startsWith("account:") &&
          nextAccountKey.startsWith("account:") &&
          this.activeAccountKey !== nextAccountKey
        ) {
          this.handleScopeLost("sign-out-or-revoked", "session-changed");
          return;
        }

        const label = resolveAccountLabel(snapshot);
        const shouldClearRevoked =
          this.state.revoked && snapshot.runtime.status === "connected";
        if (label !== this.state.accountLabel || shouldClearRevoked) {
          this.setState({
            accountLabel: label,
            ...(shouldClearRevoked ? { revoked: false } : {}),
          });
        }
        return;
      }

      const label = resolveAccountLabel(snapshot);
      if (label !== this.state.accountLabel) {
        this.setState({ accountLabel: label });
      }
    };

    shell.addEventListener("nimi:scope-change", onScopeChange);
    shell.addEventListener("nimi:revoked", onRevoked);
    shell.addEventListener("nimi:disconnected", onDisconnected);
    shell.addEventListener("nimi:state-change", onStateChange);

    this.cleanupShellListeners = () => {
      shell.removeEventListener("nimi:scope-change", onScopeChange);
      shell.removeEventListener("nimi:revoked", onRevoked);
      shell.removeEventListener("nimi:disconnected", onDisconnected);
      shell.removeEventListener("nimi:state-change", onStateChange);
    };

    const initialSnapshot = shell.snapshot ?? null;
    if (isSnapshotRevoked(initialSnapshot)) {
      this.handleScopeLost("sign-out-or-revoked", "revoked");
      return;
    }
    this.setState({
      accountLabel: resolveAccountLabel(initialSnapshot),
    });
    if (shell.scope && !shell.scope.signal.aborted) {
      const stableViewKey =
        resolveStableViewKey(initialSnapshot, shell.scope) ??
        shell.scope.viewKey;
      const accountKey =
        resolveAccountKey(initialSnapshot, stableViewKey) ?? stableViewKey;
      this.handleScopeConnected(shell.scope, stableViewKey, accountKey);
    } else if (initialSnapshot?.identity?.status === "signed-out") {
      // Sweep any orphaned account-scoped entries left behind by an expired session.
      void storage.account.clearAll();
    }
  }

  handleScopeConnected(
    scope: NimiAppScope,
    viewKey: string,
    accountKey?: string | null,
  ): void {
    const snapshot = (this.shell ?? getNimiShell())?.snapshot ?? null;
    const resolvedViewKey =
      resolveStableViewKey(snapshot, scope, viewKey) ?? scope.viewKey;
    const resolvedAccountKey =
      accountKey ??
      resolveAccountKey(snapshot, resolvedViewKey) ??
      resolvedViewKey;
    const isAccountSwitch = this.isCrossAccountTransition(
      resolvedViewKey,
      resolvedAccountKey,
    );

    this.activeScope = scope;
    this.activeViewKey = resolvedViewKey;
    this.activeAccountKey = resolvedAccountKey;

    if (isAccountSwitch) {
      // Strictly isolate cross-account transitions: purge previous account's
      // in-memory wellness reflections, backup metadata, and account-scoped storage.
      emitWellnessPurge();
      void storage.account.clearAll();
      this.setState({
        connected: true,
        status: "idle",
        viewKey: resolvedViewKey,
        accountKey: resolvedAccountKey,
        accountLabel: resolveAccountLabel(snapshot),
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        lastError: null,
        revoked: false,
      });
      void this.bridge?.onSessionPartitionChange?.({
        kind: "account-connected",
        accountKey: resolvedAccountKey,
        viewKey: resolvedViewKey,
        switchedAccount: true,
      });
      return;
    }

    this.setState({
      connected: true,
      viewKey: resolvedViewKey,
      accountKey: resolvedAccountKey,
      accountLabel: resolveAccountLabel(snapshot),
      lastError: null,
      revoked: false,
    });
    void this.bridge?.onSessionPartitionChange?.({
      kind: "account-connected",
      accountKey: resolvedAccountKey,
      viewKey: resolvedViewKey,
      switchedAccount: false,
    });
  }

  handleScopeLost(kind: ScopeLossKind, reason?: NimiScopeChangeReason): void {
    this.activeScope = null;

    if (kind === "transient-disconnect") {
      // Transient disconnect (retained: true / reason: 'transient-disconnect'):
      // ONLY abort in-flight AI streams. NEVER clear active cycle calendar,
      // retained account partition, displayed wellness reflections, or backup metadata.
      abortAllNimiWellnessStreams();
      this.setState({
        connected: false,
        status:
          this.state.status === "backing-up" ||
          this.state.status === "restoring"
            ? "idle"
            : this.state.status,
      });
      return;
    }

    if (kind === "manual-disconnect") {
      emitWellnessPurge();
      this.activeViewKey = null;
      this.activeAccountKey = null;
      void storage.account.clearAll();
      this.setState({
        connected: false,
        status: "idle",
        viewKey: null,
        accountKey: null,
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        lastError: null,
      });
      void this.bridge?.onSessionPartitionChange?.({
        kind: "account-cleared",
        reason: "manual-disconnect",
      });
      return;
    }

    // Explicit sign-out, revocation, or session change:
    // Cancel in-flight streams, purge sensitive AI wellness reflections, purge
    // private Nimi PC backup metadata, wipe account-scoped cycle storage, and
    // restore strictly isolated guest state. Explicit `signed-out` also clears
    // any prior revocation flag cleanly.
    const nextRevoked = reason === "revoked";
    emitWellnessPurge();
    this.activeViewKey = null;
    this.activeAccountKey = null;
    void storage.account.clearAll();
    this.setState({
      connected: false,
      status: "idle",
      accountLabel: null,
      viewKey: null,
      accountKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      lastError: null,
      revoked: nextRevoked,
    });
    void this.bridge?.onSessionPartitionChange?.({
      kind: "account-cleared",
      reason: "sign-out-or-revoked",
    });
  }

  // ── User-initiated explicit Backup & Restore ─────────────────────────────

  async backupToNimiPc(): Promise<BackupActionResult> {
    const zh = isZhLocale();
    const guard = await guardNimiRuntime({
      feature: zh ? "Nimi PC 私密健康备份" : "Nimi PC Private Health Backup",
      action: "storage",
    });
    if (!guard.ok) {
      if (isBlockedNimiResult(guard)) {
        return "connection-required";
      }
      this.setState({
        status: "error",
        lastError: zh
          ? "Nimi PC 存储当前不可用。"
          : "Nimi PC storage is unavailable.",
      });
      return "error";
    }

    const { scope } = guard;
    const snapshot = (this.shell ?? getNimiShell())?.snapshot ?? null;
    const stableViewKey =
      resolveStableViewKey(snapshot, scope) ?? scope.viewKey;
    const accountKey =
      resolveAccountKey(snapshot, stableViewKey) ?? stableViewKey;
    const isAccountSwitch = this.isCrossAccountTransition(
      stableViewKey,
      accountKey,
    );
    if (isAccountSwitch) {
      this.handleScopeConnected(scope, stableViewKey, accountKey);
    } else {
      this.activeScope = scope;
      this.activeViewKey = stableViewKey;
      this.activeAccountKey = accountKey;
    }
    this.setState({
      connected: true,
      viewKey: stableViewKey,
      accountKey,
      accountLabel: resolveAccountLabel(snapshot),
      status: "backing-up",
      lastError: null,
      revoked: false,
    });

    const currentData = this.captureCurrentData();
    const summary = summarizePeriData(currentData);
    const nextRevision = this.state.revision + 1;
    const updatedAt = new Date().toISOString();

    const payload: PeriBackupPayload = {
      format: "peri.nimi-backup/v1",
      schemaVersion: 1,
      revision: nextRevision,
      updatedAt,
      clientId: this.clientId,
      summary,
      data: currentData,
    };

    try {
      await writePeriBackup(scope.client.storage, payload);
      if (this.activeScope !== scope || scope.signal.aborted) {
        this.setState({ status: "idle" });
        return "error";
      }
      this.setState({
        status: "confirmed",
        revision: nextRevision,
        lastConfirmedAt: updatedAt,
        remoteSummary: summary,
        lastError: null,
      });
      return "backed-up";
    } catch (error) {
      this.setState({
        status: "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
      return "error";
    }
  }

  async restoreFromNimiPc(): Promise<RestoreActionResult> {
    const zh = isZhLocale();
    const guard = await guardNimiRuntime({
      feature: zh
        ? "从 Nimi PC 恢复私密健康备份"
        : "Restore Private Health Backup from Nimi PC",
      action: "storage",
    });
    if (!guard.ok) {
      if (isBlockedNimiResult(guard)) {
        return "connection-required";
      }
      this.setState({
        status: "error",
        lastError: zh
          ? "Nimi PC 存储当前不可用。"
          : "Nimi PC storage is unavailable.",
      });
      return "error";
    }

    const { scope } = guard;
    const snapshot = (this.shell ?? getNimiShell())?.snapshot ?? null;
    const stableViewKey =
      resolveStableViewKey(snapshot, scope) ?? scope.viewKey;
    const accountKey =
      resolveAccountKey(snapshot, stableViewKey) ?? stableViewKey;
    const isAccountSwitch = this.isCrossAccountTransition(
      stableViewKey,
      accountKey,
    );
    if (isAccountSwitch) {
      this.handleScopeConnected(scope, stableViewKey, accountKey);
    } else {
      this.activeScope = scope;
      this.activeViewKey = stableViewKey;
      this.activeAccountKey = accountKey;
    }
    this.setState({
      connected: true,
      viewKey: stableViewKey,
      accountKey,
      accountLabel: resolveAccountLabel(snapshot),
      status: "restoring",
      lastError: null,
      revoked: false,
    });

    try {
      const remoteBackup = await readPeriBackup(scope.client.storage);
      if (this.activeScope !== scope || scope.signal.aborted) {
        this.setState({ status: "idle" });
        return "error";
      }
      if (!remoteBackup) {
        this.setState({
          status: "idle",
          remoteSummary: null,
          lastError: null,
        });
        return "empty";
      }

      if (this.bridge) {
        await this.bridge.applyState(remoteBackup.data);
      }
      this.setState({
        status: "confirmed",
        revision: remoteBackup.revision,
        lastConfirmedAt: remoteBackup.updatedAt,
        remoteSummary: remoteBackup.summary,
        lastError: null,
      });
      return "restored";
    } catch (error) {
      this.setState({
        status: "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
      return "error";
    }
  }
}

export const nimiPeriSync = new NimiPeriSyncController();
