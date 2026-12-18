import {
  getNimiShell,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiShellElement,
} from "@nimiplatform/app-shell";
import type { NimiJsonValue } from "@nimiplatform/sdk/contracts";
import type { Cycle } from "../data/ICycle";
import {
  guardNimiRuntime,
  isBlockedNimiResult,
  isNimiRuntimeBuild,
  isZhLocale,
} from "./env";
import { emitWellnessPurge } from "./wellness";

export const PERI_BACKUP_JSON_PATH = "peri/v1/cycles.json";
export const PERI_BACKUP_ASSET_PATH = "peri/v1/cycles-payload.json";
/** Keep direct JSON writes comfortably under Runtime's 256 KiB single-doc limit. */
export const INLINE_JSON_LIMIT_BYTES = 200 * 1024;

const GUEST_STASH_STORAGE_KEY = "peri-nimi-guest-stash-v1";
const WORKSPACE_OWNER_STORAGE_KEY = "peri-nimi-workspace-owner-v1";

export type WorkspaceOwner = "guest" | "nimi-account";

export type NimiSyncState =
  | "guest-local"
  | "hydrating"
  | "needs-guest-decision"
  | "confirmed"
  | "syncing"
  | "dirty"
  | "disconnected-unsynced"
  | "error";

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

export interface PendingGuestDecision {
  readonly viewKey: string;
  readonly guestCycleCount: number;
  readonly remoteBackup: PeriBackupPayload | null;
}

export interface NimiSyncSnapshot {
  readonly nimiMode: boolean;
  readonly connected: boolean;
  readonly workspaceOwner: WorkspaceOwner;
  readonly syncState: NimiSyncState;
  readonly accountLabel: string | null;
  readonly viewKey: string | null;
  readonly revision: number;
  readonly lastConfirmedAt: string | null;
  readonly remoteSummary: PeriBackupSummary | null;
  readonly dirty: boolean;
  readonly lastError: string | null;
  readonly pendingGuestDecision: PendingGuestDecision | null;
}

export interface PeriAppStateBridge {
  readonly getState: () => PeriBackupData;
  readonly applyState: (
    data: PeriBackupData,
    options?: { readonly clearCyclesKeyWhenEmpty?: boolean },
  ) => Promise<void> | void;
}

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

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    code?: unknown;
    reasonCode?: unknown;
    status?: unknown;
    message?: unknown;
  };
  const combined =
    `${String(record.code ?? "")} ${String(record.reasonCode ?? "")} ${String(record.message ?? "")}`.toLowerCase();
  return (
    record.status === 404 ||
    combined.includes("not-found") ||
    combined.includes("not_found") ||
    combined.includes("not found") ||
    combined.includes("enoent") ||
    combined.includes("missing")
  );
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
    if (isNotFoundError(error)) return null;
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
): Promise<{ readonly storedVia: "json" | "assets"; readonly sizeBytes: number }> {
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

export function hasNonEmptyGuestCycles(data: PeriBackupData): boolean {
  return data.cycles.length > 0;
}

function cycleDateKey(startDate: string): string {
  const parsed = new Date(startDate);
  if (Number.isNaN(parsed.getTime())) {
    return startDate.trim();
  }
  const yyyy = parsed.getFullYear();
  const mm = String(parsed.getMonth() + 1).padStart(2, "0");
  const dd = String(parsed.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function mergePeriBackupData(
  remote: PeriBackupData,
  guest: PeriBackupData,
): PeriBackupData {
  const byDate = new Map<string, Cycle>();
  for (const cycle of remote.cycles) {
    byDate.set(cycleDateKey(cycle.startDate), { ...cycle });
  }
  for (const cycle of guest.cycles) {
    const key = cycleDateKey(cycle.startDate);
    if (!byDate.has(key)) {
      byDate.set(key, { ...cycle });
    }
  }
  const mergedCycles = [...byDate.values()].sort(
    (a, b) => new Date(b.startDate).getTime() - new Date(a.startDate).getTime(),
  );
  return {
    cycles: mergedCycles,
    maxNumberOfDisplayedCycles: Math.max(
      remote.maxNumberOfDisplayedCycles || 6,
      guest.maxNumberOfDisplayedCycles || 6,
    ),
    theme: remote.theme ?? guest.theme,
    language: remote.language ?? guest.language,
  };
}

function readStoredOwner(): WorkspaceOwner {
  if (typeof window === "undefined") return "guest";
  try {
    return window.localStorage.getItem(WORKSPACE_OWNER_STORAGE_KEY) ===
      "nimi-account"
      ? "nimi-account"
      : "guest";
  } catch {
    return "guest";
  }
}

function writeStoredOwner(owner: WorkspaceOwner): void {
  if (typeof window === "undefined") return;
  try {
    if (owner === "nimi-account") {
      window.localStorage.setItem(WORKSPACE_OWNER_STORAGE_KEY, "nimi-account");
    } else {
      window.localStorage.removeItem(WORKSPACE_OWNER_STORAGE_KEY);
    }
  } catch {
    // Ignore storage failures.
  }
}

function saveGuestStash(data: PeriBackupData): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(GUEST_STASH_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore quota errors.
  }
}

function readAndClearGuestStash(): PeriBackupData | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(GUEST_STASH_STORAGE_KEY);
    window.localStorage.removeItem(GUEST_STASH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PeriBackupData>;
    if (Array.isArray(parsed.cycles) && parsed.cycles.every(isValidCycle)) {
      return {
        cycles: parsed.cycles,
        maxNumberOfDisplayedCycles:
          typeof parsed.maxNumberOfDisplayedCycles === "number"
            ? parsed.maxNumberOfDisplayedCycles
            : 6,
        theme: parsed.theme,
        language: parsed.language,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function clearGuestStash(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(GUEST_STASH_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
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

// ── Session & Private Health Backup Controller ──────────────────────────────

export class NimiPeriSyncController {
  private readonly listeners = new Set<SnapshotListener>();
  private readonly clientId = randomClientId();
  private started = false;
  private shell: NimiShellElement | null = null;
  private activeScope: NimiAppScope | null = null;
  private activeViewKey: string | null = null;
  private inMemoryGuestStash: PeriBackupData | null = null;
  private suppressDirtyTracking = false;
  private bridge: PeriAppStateBridge | null = null;
  private cleanupShellListeners: (() => void) | null = null;
  private state: NimiSyncSnapshot;

  constructor() {
    this.state = {
      nimiMode: isNimiRuntimeBuild(),
      connected: false,
      workspaceOwner: readStoredOwner(),
      syncState: "guest-local",
      accountLabel: null,
      viewKey: null,
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      dirty: false,
      lastError: null,
      pendingGuestDecision: null,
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

  notifyLocalCyclesChanged(): void {
    if (this.suppressDirtyTracking) return;
    if (this.state.workspaceOwner === "nimi-account") {
      this.setState({
        dirty: true,
        syncState: this.state.connected ? "dirty" : "disconnected-unsynced",
      });
    }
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

  private async applyAppData(
    data: PeriBackupData,
    options?: { readonly clearCyclesKeyWhenEmpty?: boolean },
  ): Promise<void> {
    if (!this.bridge) return;
    this.suppressDirtyTracking = true;
    try {
      await this.bridge.applyState(data, options);
    } finally {
      this.suppressDirtyTracking = false;
    }
  }

  private async purgeToGuestWorkspace(): Promise<void> {
    const stashed = readAndClearGuestStash() ?? this.inMemoryGuestStash;
    this.inMemoryGuestStash = null;
    const current = this.captureCurrentData();
    const nextData: PeriBackupData = stashed ?? {
      cycles: [],
      maxNumberOfDisplayedCycles: current.maxNumberOfDisplayedCycles || 6,
      theme: current.theme,
      language: current.language,
    };
    await this.applyAppData(nextData, { clearCyclesKeyWhenEmpty: true });
    writeStoredOwner("guest");
  }

  /**
   * Passive startup: observes `<nimi-shell>` without ever calling
   * `requireNimiRuntime({ silent: false })` or opening Nimi Center.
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
        // Running standalone outside Nimi Shell — stay silently in Guest Preview.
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
        }>
      ).detail;
      if (detail?.scope && !detail.scope.signal.aborted) {
        void this.handleScopeConnected(
          detail.scope,
          detail.viewKey ?? detail.scope.viewKey,
        );
      } else {
        void this.handleScopeLost({
          purgeAuthenticatedState:
            !detail?.viewKey || shell.snapshot?.identity?.status !== "signed-in",
        });
      }
    };

    const onRevoked = () => {
      void this.handleScopeLost({ purgeAuthenticatedState: true });
    };

    const onDisconnected = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          readonly manual: boolean;
          readonly retained: boolean;
        }>
      ).detail;
      void this.handleScopeLost({
        purgeAuthenticatedState: detail ? !detail.retained : false,
      });
    };

    const onStateChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ readonly snapshot: NimiAppSessionSnapshot }>
      ).detail;
      const label = resolveAccountLabel(
        detail?.snapshot ?? shell.snapshot ?? null,
      );
      if (label !== this.state.accountLabel) {
        this.setState({ accountLabel: label });
      }
      if (detail?.snapshot?.identity?.status === "signed-out") {
        void this.handleScopeLost({ purgeAuthenticatedState: true });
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

    this.setState({ accountLabel: resolveAccountLabel(shell.snapshot ?? null) });
    if (shell.scope && !shell.scope.signal.aborted) {
      void this.handleScopeConnected(shell.scope, shell.scope.viewKey);
    }
  }

  async handleScopeConnected(
    scope: NimiAppScope,
    viewKey: string,
  ): Promise<void> {
    const previousViewKey = this.activeViewKey;
    const isAccountSwitch =
      previousViewKey !== null &&
      previousViewKey !== viewKey &&
      this.state.workspaceOwner === "nimi-account";

    this.activeScope = scope;
    this.activeViewKey = viewKey;
    this.setState({
      connected: true,
      viewKey,
      accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      syncState: "hydrating",
      lastError: null,
    });

    if (isAccountSwitch) {
      emitWellnessPurge();
      await this.purgeToGuestWorkspace();
    }

    let remoteBackup: PeriBackupPayload | null;
    try {
      remoteBackup = await readPeriBackup(scope.client.storage);
    } catch (error) {
      this.setState({
        syncState: "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (this.activeScope !== scope || scope.signal.aborted) return;

    const currentData = this.captureCurrentData();
    const owner = this.state.workspaceOwner;

    if (owner === "guest" && hasNonEmptyGuestCycles(currentData)) {
      // Strict guest isolation: NEVER silently merge guest cycles into a Nimi PC account!
      this.setState({
        syncState: "needs-guest-decision",
        remoteSummary: remoteBackup ? remoteBackup.summary : null,
        revision: remoteBackup?.revision ?? 0,
        lastConfirmedAt: remoteBackup?.updatedAt ?? null,
        pendingGuestDecision: {
          viewKey,
          guestCycleCount: currentData.cycles.length,
          remoteBackup,
        },
      });
      return;
    }

    if (owner === "guest") {
      // Empty guest workspace: safe to switch to authenticated Nimi account workspace.
      writeStoredOwner("nimi-account");
      if (remoteBackup) {
        await this.applyAppData(remoteBackup.data);
        this.setState({
          workspaceOwner: "nimi-account",
          syncState: "confirmed",
          revision: remoteBackup.revision,
          lastConfirmedAt: remoteBackup.updatedAt,
          remoteSummary: remoteBackup.summary,
          dirty: false,
          pendingGuestDecision: null,
        });
      } else {
        this.setState({
          workspaceOwner: "nimi-account",
          syncState: "dirty",
          revision: 0,
          lastConfirmedAt: null,
          remoteSummary: null,
          dirty: false,
          pendingGuestDecision: null,
        });
      }
      return;
    }

    // Reconnect on same Nimi account viewKey.
    this.setState({
      syncState: this.state.dirty
        ? "dirty"
        : remoteBackup
          ? "confirmed"
          : "dirty",
      revision: Math.max(this.state.revision, remoteBackup?.revision ?? 0),
      lastConfirmedAt: remoteBackup?.updatedAt ?? this.state.lastConfirmedAt,
      remoteSummary: remoteBackup?.summary ?? this.state.remoteSummary,
      pendingGuestDecision: null,
    });
  }

  async handleScopeLost(options: {
    readonly purgeAuthenticatedState: boolean;
  }): Promise<void> {
    emitWellnessPurge();
    this.activeScope = null;

    if (options.purgeAuthenticatedState) {
      const wasAuthenticated = this.state.workspaceOwner === "nimi-account";
      this.activeViewKey = null;
      writeStoredOwner("guest");
      this.setState({
        connected: false,
        workspaceOwner: "guest",
        syncState: "guest-local",
        accountLabel: null,
        viewKey: null,
        revision: 0,
        lastConfirmedAt: null,
        remoteSummary: null,
        dirty: false,
        lastError: null,
        pendingGuestDecision: null,
      });
      if (wasAuthenticated) {
        await this.purgeToGuestWorkspace();
      }
      return;
    }

    this.setState({
      connected: false,
      pendingGuestDecision: null,
      syncState:
        this.state.workspaceOwner === "nimi-account"
          ? "disconnected-unsynced"
          : "guest-local",
    });
  }

  // ── Explicit guest isolation resolutions ─────────────────────────────────

  async importGuestIntoNimiAccount(): Promise<boolean> {
    const decision = this.state.pendingGuestDecision;
    const scope = this.activeScope;
    if (!decision || !scope || scope.signal.aborted) return false;

    const guestData = this.captureCurrentData();
    const mergedData = decision.remoteBackup
      ? mergePeriBackupData(decision.remoteBackup.data, guestData)
      : guestData;

    await this.applyAppData(mergedData);
    writeStoredOwner("nimi-account");
    clearGuestStash();
    this.inMemoryGuestStash = null;
    this.setState({
      workspaceOwner: "nimi-account",
      pendingGuestDecision: null,
      revision: decision.remoteBackup?.revision ?? 0,
    });

    return this.backupToNimiPc();
  }

  async loadRemoteBackupAndStashGuest(): Promise<void> {
    const decision = this.state.pendingGuestDecision;
    if (!decision) return;

    const guestData = this.captureCurrentData();
    saveGuestStash(guestData);
    this.inMemoryGuestStash = guestData;
    writeStoredOwner("nimi-account");

    if (decision.remoteBackup) {
      await this.applyAppData(decision.remoteBackup.data);
      this.setState({
        workspaceOwner: "nimi-account",
        syncState: "confirmed",
        revision: decision.remoteBackup.revision,
        lastConfirmedAt: decision.remoteBackup.updatedAt,
        remoteSummary: decision.remoteBackup.summary,
        dirty: false,
        pendingGuestDecision: null,
      });
      return;
    }

    await this.applyAppData(
      {
        cycles: [],
        maxNumberOfDisplayedCycles: guestData.maxNumberOfDisplayedCycles || 6,
        theme: guestData.theme,
        language: guestData.language,
      },
      { clearCyclesKeyWhenEmpty: true },
    );
    this.setState({
      workspaceOwner: "nimi-account",
      syncState: "dirty",
      revision: 0,
      lastConfirmedAt: null,
      remoteSummary: null,
      dirty: false,
      pendingGuestDecision: null,
    });
  }

  keepGuestLocalWithoutSync(): void {
    this.setState({
      pendingGuestDecision: null,
      workspaceOwner: "guest",
      syncState: "guest-local",
    });
  }

  // ── User-initiated explicit Backup & Restore ─────────────────────────────

  async backupToNimiPc(): Promise<boolean> {
    const zh = isZhLocale();
    let scope = this.activeScope;
    if (!scope || scope.signal.aborted) {
      const guard = await guardNimiRuntime({
        feature: zh ? "Nimi PC 私密健康备份" : "Nimi PC Private Health Backup",
        action: "storage",
      });
      if (!guard.ok) {
        if (!isBlockedNimiResult(guard)) {
          this.setState({
            syncState: "error",
            lastError: zh
              ? "Nimi PC 存储当前不可用。"
              : "Nimi PC storage is unavailable.",
          });
        }
        return false;
      }
      scope = guard.scope;
      this.activeScope = scope;
      this.activeViewKey = scope.viewKey;
      this.setState({
        connected: true,
        viewKey: scope.viewKey,
        accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      });
    }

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

    this.setState({ syncState: "syncing", lastError: null });
    try {
      await writePeriBackup(scope.client.storage, payload);
      if (this.activeScope !== scope || scope.signal.aborted) {
        this.setState({ syncState: "disconnected-unsynced", dirty: true });
        return false;
      }
      writeStoredOwner("nimi-account");
      clearGuestStash();
      this.inMemoryGuestStash = null;
      this.setState({
        workspaceOwner: "nimi-account",
        syncState: "confirmed",
        revision: nextRevision,
        lastConfirmedAt: updatedAt,
        remoteSummary: summary,
        dirty: false,
        lastError: null,
        pendingGuestDecision: null,
      });
      return true;
    } catch (error) {
      this.setState({
        syncState: "error",
        dirty: true,
        lastError: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async restoreFromNimiPc(): Promise<
    "restored" | "empty" | "connection-required" | "error"
  > {
    const zh = isZhLocale();
    let scope = this.activeScope;
    if (!scope || scope.signal.aborted) {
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
          syncState: "error",
          lastError: zh
            ? "Nimi PC 存储当前不可用。"
            : "Nimi PC storage is unavailable.",
        });
        return "error";
      }
      scope = guard.scope;
      this.activeScope = scope;
      this.activeViewKey = scope.viewKey;
      this.setState({
        connected: true,
        viewKey: scope.viewKey,
        accountLabel: resolveAccountLabel(this.shell?.snapshot ?? null),
      });
    }

    this.setState({ syncState: "hydrating", lastError: null });
    try {
      const remoteBackup = await readPeriBackup(scope.client.storage);
      if (this.activeScope !== scope || scope.signal.aborted) {
        this.setState({ syncState: "disconnected-unsynced" });
        return "error";
      }
      if (!remoteBackup) {
        this.setState({
          syncState:
            this.state.workspaceOwner === "nimi-account"
              ? "dirty"
              : "guest-local",
          remoteSummary: null,
        });
        return "empty";
      }

      // If switching from non-empty guest data during explicit restore, stash guest data safely.
      if (this.state.workspaceOwner === "guest") {
        const guestData = this.captureCurrentData();
        if (hasNonEmptyGuestCycles(guestData)) {
          saveGuestStash(guestData);
          this.inMemoryGuestStash = guestData;
        }
      }

      await this.applyAppData(remoteBackup.data);
      writeStoredOwner("nimi-account");
      this.setState({
        workspaceOwner: "nimi-account",
        syncState: "confirmed",
        revision: remoteBackup.revision,
        lastConfirmedAt: remoteBackup.updatedAt,
        remoteSummary: remoteBackup.summary,
        dirty: false,
        lastError: null,
        pendingGuestDecision: null,
      });
      return "restored";
    } catch (error) {
      this.setState({
        syncState: "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
      return "error";
    }
  }
}

export const nimiPeriSync = new NimiPeriSyncController();
