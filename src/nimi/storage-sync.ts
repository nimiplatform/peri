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
  | "idle"
  | "backing-up"
  | "restoring"
  | "confirmed"
  | "error";

export type ScopeLossKind =
  | "transient-disconnect"
  | "manual-disconnect"
  | "sign-out-or-revoked";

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
  readonly viewKey: string | null;
  readonly revision: number;
  readonly lastConfirmedAt: string | null;
  readonly remoteSummary: PeriBackupSummary | null;
  readonly lastError: string | null;
}

export interface PeriAppStateBridge {
  readonly getState: () => PeriBackupData;
  readonly applyState: (data: PeriBackupData) => Promise<void> | void;
}

export type BackupActionResult = "backed-up" | "connection-required" | "error";
export type RestoreActionResult =
  | "restored"
  | "empty"
  | "connection-required"
  | "error";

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
  if (detail?.reason === "signed-out" || detail?.reason === "revoked") {
    return "sign-out-or-revoked";
  }
  if (detail?.reason === "manual-disconnect") {
    return "manual-disconnect";
  }
  if (
    detail?.retained === true ||
    detail?.reason === "transient-disconnect"
  ) {
    return "transient-disconnect";
  }
  if (detail?.retained === false) {
    return "sign-out-or-revoked";
  }
  return "transient-disconnect";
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
  private bridge: PeriAppStateBridge | null = null;
  private cleanupShellListeners: (() => void) | null = null;
  private state: NimiSyncSnapshot;

  constructor() {
    this.state = {
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      status: "idle",
      accountLabel: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      lastError: null,
    };
  }

  getSnapshot(): NimiSyncSnapshot {
    return this.state;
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

  private hasCachedAccountState(): boolean {
    return (
      this.activeScope !== null ||
      this.activeViewKey !== null ||
      this.state.connected ||
      this.state.accountLabel !== null ||
      this.state.viewKey !== null ||
      this.state.revision > 0 ||
      this.state.lastConfirmedAt !== null ||
      this.state.remoteSummary !== null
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
      if (detail?.scope && !detail.scope.signal.aborted) {
        this.handleScopeConnected(
          detail.scope,
          detail.viewKey ?? detail.scope.viewKey,
        );
      } else {
        this.handleScopeLost(classifyScopeLoss(detail));
      }
    };

    const onRevoked = () => {
      this.handleScopeLost("sign-out-or-revoked");
    };

    const onDisconnected = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          readonly manual?: boolean;
          readonly retained?: boolean;
        }>
      ).detail;
      if (detail?.retained === false) {
        this.handleScopeLost(
          detail.manual ? "manual-disconnect" : "sign-out-or-revoked",
        );
      } else {
        this.handleScopeLost("transient-disconnect");
      }
    };

    const onStateChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ readonly snapshot: NimiAppSessionSnapshot }>
      ).detail;
      const snapshot = detail?.snapshot ?? shell.snapshot ?? null;
      const label = resolveAccountLabel(snapshot);
      if (label !== this.state.accountLabel) {
        this.setState({ accountLabel: label });
      }
      if (
        snapshot?.identity?.status === "signed-out" &&
        this.hasCachedAccountState()
      ) {
        this.handleScopeLost("sign-out-or-revoked");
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

    this.setState({
      accountLabel: resolveAccountLabel(shell.snapshot ?? null),
    });
    if (shell.scope && !shell.scope.signal.aborted) {
      this.handleScopeConnected(shell.scope, shell.scope.viewKey);
    }
  }

  handleScopeConnected(scope: NimiAppScope, viewKey: string): void {
    const isAccountSwitch =
      this.activeViewKey !== null && this.activeViewKey !== viewKey;

    this.activeScope = scope;
    this.activeViewKey = viewKey;

    if (isAccountSwitch) {
      // Clear private in-memory reflections and backup metadata from the previous account
      // without ever silently overwriting or wiping Peri's local cycle calendar.
      emitWellnessPurge();
      this.setState({
        connected: true,
        status: "idle",
        viewKey,
        accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        lastError: null,
      });
      return;
    }

    this.setState({
      connected: true,
      viewKey,
      accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      lastError: null,
    });
  }

  handleScopeLost(kind: ScopeLossKind): void {
    this.activeScope = null;

    if (kind === "transient-disconnect") {
      // Transient disconnect (retained: true / reason: 'transient-disconnect'):
      // ONLY abort in-flight AI streams. NEVER clear active cycle calendar,
      // local health logs, displayed wellness reflections, or retained metadata.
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
      abortAllNimiWellnessStreams();
      this.activeViewKey = null;
      this.setState({
        connected: false,
        status: "idle",
        viewKey: null,
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        lastError: null,
      });
      return;
    }

    // Explicit sign-out or revocation: cancel in-flight streams, clear in-memory
    // sensitive AI reflections, and clear private Nimi PC backup metadata cache.
    // Active local cycle calendar and local health logs are NEVER wiped.
    emitWellnessPurge();
    this.activeViewKey = null;
    this.setState({
      connected: false,
      status: "idle",
      accountLabel: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      lastError: null,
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
    this.activeScope = scope;
    this.activeViewKey = scope.viewKey;
    this.setState({
      connected: true,
      viewKey: scope.viewKey,
      accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      status: "backing-up",
      lastError: null,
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
    this.activeScope = scope;
    this.activeViewKey = scope.viewKey;
    this.setState({
      connected: true,
      viewKey: scope.viewKey,
      accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      status: "restoring",
      lastError: null,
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
