import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";
import type { Cycle } from "../data/ICycle";
import { storage } from "../data/Storage";
import {
  isWellnessSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  setRequireRuntimeOverride,
  WELLNESS_SLOT_ID,
} from "../nimi/env";
import {
  classifyScopeLoss,
  isSnapshotRevoked,
  NimiPeriSyncController,
  PERI_BACKUP_JSON_PATH,
  readPeriBackup,
  resolveAccountKey,
  resolveStableViewKey,
  writePeriBackup,
  type PeriBackupData,
  type PeriBackupPayload,
  type PeriSessionPartitionEvent,
} from "../nimi/storage-sync";
import {
  abortAllNimiWellnessStreams,
  getActiveNimiWellnessStreamCount,
  onWellnessPurge,
  streamWellnessReflection,
} from "../nimi/wellness";

interface InMemoryStorageMock {
  readonly jsonDocs: Map<string, unknown>;
  readonly assetBlobs: Map<string, { bytes: Uint8Array; sha256: string }>;
  readonly api: NimiAppScope["client"]["storage"];
}

function createInMemoryRuntimeStorage(): InMemoryStorageMock {
  const jsonDocs = new Map<string, unknown>();
  const assetBlobs = new Map<string, { bytes: Uint8Array; sha256: string }>();

  const api = {
    readJson: vi.fn((path: string) => {
      if (!jsonDocs.has(path)) {
        const err = Object.assign(new Error("Entry not found"), {
          code: "not-found",
        });
        return Promise.reject(err);
      }
      return Promise.resolve({ value: jsonDocs.get(path) });
    }),
    writeJson: vi.fn((path: string, value: unknown) => {
      jsonDocs.set(path, structuredClone(value));
      return Promise.resolve();
    }),
    assets: {
      write: vi.fn(async (req: { relativePath: string; body: Uint8Array }) => {
        const copy = new Uint8Array(req.body.byteLength);
        copy.set(req.body);
        const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
        const hex = [...new Uint8Array(digest)]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
        const sha256 = `sha256:${hex}`;
        assetBlobs.set(req.relativePath, { bytes: copy, sha256 });
        return { sha256, sizeBytes: copy.byteLength };
      }),
      read: vi.fn((req: { relativePath: string }) => {
        const entry = assetBlobs.get(req.relativePath);
        if (!entry) {
          return Promise.reject(
            Object.assign(new Error("Not found"), { code: "not-found" }),
          );
        }
        return Promise.resolve({
          body: (async function* () {
            yield Promise.resolve(entry.bytes);
          })(),
        });
      }),
    },
  } as unknown as NimiAppScope["client"]["storage"];

  return { jsonDocs, assetBlobs, api };
}

function createMockScope(
  viewKey: string,
  storageApi: NimiAppScope["client"]["storage"],
  aiStreamTurn?: ReturnType<typeof vi.fn>,
): { scope: NimiAppScope; abortController: AbortController } {
  const abortController = new AbortController();
  const scope = {
    viewKey,
    signal: abortController.signal,
    client: {
      storage: storageApi,
      aiConfig: {
        get: vi.fn().mockResolvedValue({
          revision: "1",
          effectiveSelections: [
            { capabilityContract: "text.generate", state: "ready", resource: { oneofKind: "local" } },
          ],
        }),
      },
      ...(aiStreamTurn ? { ai: { text: { streamTurn: aiStreamTurn } } } : {}),
    },
  } as unknown as NimiAppScope;
  return { scope, abortController };
}

function createFakeShell(
  initialScope: NimiAppScope | null = null,
): NimiShellElement & EventTarget {
  const target = new EventTarget() as NimiShellElement & EventTarget;
  Object.defineProperty(target, "scope", {
    value: initialScope,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(target, "snapshot", {
    value: {
      identity: initialScope
        ? {
            status: "signed-in",
            user: { displayName: "Ada", handle: "@ada" },
          }
        : { status: "signed-out", user: null },
    },
    writable: true,
    configurable: true,
  });
  return target;
}

const localCycle: Cycle = {
  cycleLength: 28,
  periodLength: 5,
  startDate: "2026-03-01T00:00:00.000Z",
};

const backedUpCycle: Cycle = {
  cycleLength: 30,
  periodLength: 6,
  startDate: "2026-04-01T00:00:00.000Z",
};

describe("Peri Nimi PC Private Health Backup & v2 Scope Lifecycle", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setRequireRuntimeOverride(null);
    abortAllNimiWellnessStreams();
  });

  it("backs up and restores cycles explicitly via peri/v1/cycles.json", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("acct-1", store.api);
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    let appState: PeriBackupData = {
      cycles: [localCycle],
      maxNumberOfDisplayedCycles: 6,
      theme: "basic",
      language: "en",
    };

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: (next) => {
        appState = { ...next, cycles: [...next.cycles] };
      },
    });

    const saveResult = await controller.backupToNimiPc();
    expect(saveResult).toBe("backed-up");
    expect(store.jsonDocs.has(PERI_BACKUP_JSON_PATH)).toBe(true);
    expect(controller.getSnapshot().status).toBe("confirmed");
    expect(controller.getSnapshot().remoteSummary?.cycleCount).toBe(1);

    // Clear local state and explicitly restore from Nimi PC
    appState = { cycles: [], maxNumberOfDisplayedCycles: 6 };
    const restored = await controller.restoreFromNimiPc();
    expect(restored).toBe("restored");
    expect(appState.cycles).toEqual([localCycle]);
  });

  it("does NOT silently overwrite local cycles or trigger forced guest-import state on connect", async () => {
    const store = createInMemoryRuntimeStorage();
    const remotePayload: PeriBackupPayload = {
      format: "peri.nimi-backup/v1",
      schemaVersion: 1,
      revision: 2,
      updatedAt: "2026-04-02T10:00:00.000Z",
      clientId: "other-device",
      summary: { cycleCount: 1, maxNumberOfDisplayedCycles: 6 },
      data: {
        cycles: [backedUpCycle],
        maxNumberOfDisplayedCycles: 6,
        theme: "basic",
        language: "en",
      },
    };
    await writePeriBackup(store.api, remotePayload);

    let appState: PeriBackupData = {
      cycles: [localCycle],
      maxNumberOfDisplayedCycles: 6,
      theme: "basic",
      language: "en",
    };
    const applySpy = vi.fn((next: PeriBackupData) => {
      appState = { ...next, cycles: [...next.cycles] };
    });

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: applySpy,
    });

    const { scope } = createMockScope("acct-1", store.api);
    const shell = createFakeShell(null);
    controller.attachShell(shell);

    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope,
          viewKey: "acct-1",
          retained: false,
          reason: "connected",
        },
      }),
    );

    // Connecting passively observes the scope without modifying local cycles or popping any dialog.
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().viewKey).toBe("acct-1");
    expect(applySpy).not.toHaveBeenCalled();
    expect(appState.cycles).toEqual([localCycle]);
  });

  it("preserves active cycle calendar, local logs, and backup metadata on transient disconnect while aborting in-flight AI streams", async () => {
    const store = createInMemoryRuntimeStorage();
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });
    const streamTurnSpy = vi.fn().mockResolvedValue({
      cancel: cancelSpy,
      async *[Symbol.asyncIterator]() {
        yield {
          type: "delta",
          sequence: "1",
          traceId: "trace-transient",
          itemIndex: 0,
          text: "Partial",
        };
        await waitGate;
      },
    });
    const { scope } = createMockScope(
      "acct-transient",
      store.api,
      streamTurnSpy,
    );
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    let appState: PeriBackupData = {
      cycles: [localCycle],
      maxNumberOfDisplayedCycles: 6,
    };
    const applySpy = vi.fn((next: PeriBackupData) => {
      appState = { ...next, cycles: [...next.cycles] };
    });

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: applySpy,
    });

    const shell = createFakeShell(scope);
    controller.attachShell(shell);
    expect(await controller.backupToNimiPc()).toBe("backed-up");
    const confirmedAtBefore = controller.getSnapshot().lastConfirmedAt;
    expect(confirmedAtBefore).not.toBeNull();

    // Start an in-flight AI wellness stream
    const streamPromise = streamWellnessReflection({
      mode: "trend-summary",
      summary: {
        trackedCyclesCount: 1,
        completedCyclesCount: 1,
        averageCycleLength: 28,
        minCycleLength: 28,
        maxCycleLength: 28,
        cycleVariabilityDays: null,
        averagePeriodLength: 5,
        currentCycleDay: 10,
        currentPhaseKey: "follicular",
        relativeDurations: [],
      },
      scope: { includeAveragesAndPhase: true, includeRelativeDurations: false },
      personalNote: "",
    });

    await vi.waitFor(() => {
      expect(getActiveNimiWellnessStreamCount()).toBe(1);
    });

    const purgeSpy = vi.fn();
    const unsubPurge = onWellnessPurge(purgeSpy);

    // Transient disconnect with retained: true and reason: 'transient-disconnect'
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: null,
          viewKey: "acct-transient",
          retained: true,
          reason: "transient-disconnect",
        },
      }),
    );

    releaseWait();
    const streamResult = await streamPromise;
    unsubPurge();

    // In-flight AI stream is cancelled cleanly...
    expect(streamResult.status).toBe("cancelled");
    expect(cancelSpy).toHaveBeenCalled();
    expect(getActiveNimiWellnessStreamCount()).toBe(0);
    // ...but displayed wellness state, active cycle calendar, and retained backup metadata are NEVER wiped!
    expect(purgeSpy).not.toHaveBeenCalled();
    expect(applySpy).not.toHaveBeenCalled();
    expect(appState.cycles).toEqual([localCycle]);
    expect(controller.getSnapshot().connected).toBe(false);
    expect(controller.getSnapshot().lastConfirmedAt).toBe(confirmedAtBefore);
    expect(controller.getSnapshot().remoteSummary?.cycleCount).toBe(1);
  });

  it("clears private Nimi PC backup metadata cache & wellness memory on explicit sign-out/revocation WITHOUT wiping local cycles", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("acct-signout", store.api);
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    let appState: PeriBackupData = {
      cycles: [localCycle, backedUpCycle],
      maxNumberOfDisplayedCycles: 6,
    };
    const applySpy = vi.fn((next: PeriBackupData) => {
      appState = { ...next, cycles: [...next.cycles] };
    });

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: applySpy,
    });

    const shell = createFakeShell(scope);
    controller.attachShell(shell);
    expect(await controller.backupToNimiPc()).toBe("backed-up");
    expect(controller.getSnapshot().remoteSummary?.cycleCount).toBe(2);
    expect(controller.getSnapshot().lastConfirmedAt).not.toBeNull();

    const purgeSpy = vi.fn();
    const unsubPurge = onWellnessPurge(purgeSpy);

    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: null,
          viewKey: null,
          retained: false,
          reason: "signed-out",
        },
      }),
    );
    unsubPurge();

    // Private Nimi PC backup metadata cache & wellness reflections are cleared...
    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().connected).toBe(false);
    expect(controller.getSnapshot().viewKey).toBeNull();
    expect(controller.getSnapshot().accountLabel).toBeNull();
    expect(controller.getSnapshot().revision).toBe(0);
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull();
    expect(controller.getSnapshot().remoteSummary).toBeNull();
    // ...and active cycle calendar / local health logs remain untouched!
    expect(applySpy).not.toHaveBeenCalled();
    expect(appState.cycles).toEqual([localCycle, backedUpCycle]);

    // Also verify nimi:revoked behaves identically
    controller.handleScopeConnected(scope, "acct-signout");
    expect(await controller.backupToNimiPc()).toBe("backed-up");
    const revokePurgeSpy = vi.fn();
    const unsubRevoke = onWellnessPurge(revokePurgeSpy);
    shell.dispatchEvent(new CustomEvent("nimi:revoked"));
    unsubRevoke();

    expect(revokePurgeSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull();
    expect(controller.getSnapshot().remoteSummary).toBeNull();
    expect(appState.cycles).toEqual([localCycle, backedUpCycle]);
  });

  it("classifies v2 nimi:scope-change detail retained/reason safely", () => {
    expect(
      classifyScopeLoss({ retained: true, reason: "transient-disconnect" }),
    ).toBe("transient-disconnect");
    expect(classifyScopeLoss({ retained: true })).toBe("transient-disconnect");
    expect(classifyScopeLoss(undefined)).toBe("transient-disconnect");
    expect(
      classifyScopeLoss({ retained: false, reason: "manual-disconnect" }),
    ).toBe("manual-disconnect");
    expect(classifyScopeLoss({ retained: false, reason: "signed-out" })).toBe(
      "sign-out-or-revoked",
    );
    expect(classifyScopeLoss({ retained: false, reason: "revoked" })).toBe(
      "sign-out-or-revoked",
    );
    expect(
      classifyScopeLoss({ retained: false, reason: "session-changed" }),
    ).toBe("sign-out-or-revoked");
    expect(classifyScopeLoss({ reason: "session-changed" })).toBe(
      "sign-out-or-revoked",
    );
    expect(classifyScopeLoss({ retained: false })).toBe("sign-out-or-revoked");
  });

  it("prefers stable view.viewKey over connection-scoped scope.viewKey across transient reconnects", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope: scope1 } = createMockScope("connection-1", store.api);
    const { scope: scope2 } = createMockScope("connection-2", store.api);

    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope: scope1 }),
    );

    const shell = createFakeShell(scope1);
    Object.defineProperty(shell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: "signed-in",
          user: { displayName: "Ada", handle: "@ada", accountId: "acct-ada" },
          viewKey: "identity-1",
          signal: new AbortController().signal,
        },
        runtime: { status: "connected", scope: scope1 },
        busy: "none",
        issue: null,
        revoked: false,
        view: { viewKey: "web-1-1", scope: scope1 },
      },
      writable: true,
      configurable: true,
    });

    expect(resolveStableViewKey(shell.snapshot, scope1)).toBe("web-1-1");
    expect(resolveAccountKey(shell.snapshot)).toBe("account:acct-ada");

    const events: PeriSessionPartitionEvent[] = [];
    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => ({
        cycles: [localCycle],
        maxNumberOfDisplayedCycles: 6,
      }),
      applyState: vi.fn(),
      onSessionPartitionChange: (ev) => {
        events.push(ev);
      },
    });
    controller.attachShell(shell);

    expect(controller.getSnapshot().viewKey).toBe("web-1-1");
    expect(controller.getSnapshot().accountKey).toBe("account:acct-ada");
    expect(await controller.backupToNimiPc()).toBe("backed-up");
    const confirmedAt = controller.getSnapshot().lastConfirmedAt;
    expect(confirmedAt).not.toBeNull();

    const purgeSpy = vi.fn();
    const unsubPurge = onWellnessPurge(purgeSpy);

    // Transient disconnect retains view.viewKey
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: null,
          viewKey: "web-1-1",
          retained: true,
          reason: "transient-disconnect",
        },
      }),
    );

    // Reconnect yields a brand-new connection-scoped scope.viewKey ("connection-2"),
    // while view.viewKey stays stably "web-1-1" -> must NOT trigger account switch!
    Object.defineProperty(shell, "scope", {
      value: scope2,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(shell, "snapshot", {
      value: {
        ...shell.snapshot,
        runtime: { status: "connected", scope: scope2 },
        view: { viewKey: "web-1-1", scope: scope2 },
      },
      writable: true,
      configurable: true,
    });
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: scope2,
          viewKey: "web-1-1",
          retained: true,
          reason: "connected",
        },
      }),
    );
    unsubPurge();

    expect(purgeSpy).not.toHaveBeenCalled();
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().viewKey).toBe("web-1-1");
    expect(controller.getSnapshot().lastConfirmedAt).toBe(confirmedAt);
    expect(
      events.some(
        (ev) => ev.kind === "account-connected" && ev.switchedAccount,
      ),
    ).toBe(false);
  });

  it("clears revocation state on explicit signed-out and handles manual-disconnect followed by signed-out", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("acct-revoke-signout", store.api);
    setRequireRuntimeOverride(vi.fn().mockResolvedValue({ ok: true, scope }));

    const partitionEvents: PeriSessionPartitionEvent[] = [];
    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => ({
        cycles: [localCycle],
        maxNumberOfDisplayedCycles: 6,
      }),
      applyState: vi.fn(),
      onSessionPartitionChange: (ev) => {
        partitionEvents.push(ev);
      },
    });

    const shell = createFakeShell(scope);
    controller.attachShell(shell);
    expect(await controller.backupToNimiPc()).toBe("backed-up");

    // 1. Revocation sets revoked flag & clears account state
    shell.dispatchEvent(new CustomEvent("nimi:revoked"));
    expect(controller.getSnapshot().revoked).toBe(true);
    expect(controller.getSnapshot().accountKey).toBeNull();
    expect(controller.getSnapshot().viewKey).toBeNull();

    // 2. Explicit signed-out via nimi:state-change clears revoked cleanly
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: { status: "signed-out" },
            runtime: { status: "disconnected", reason: "signed-out" },
            busy: "none",
            issue: null,
            revoked: false,
            view: null,
          },
        },
      }),
    );
    expect(controller.getSnapshot().revoked).toBe(false);
    expect(controller.getSnapshot().accountLabel).toBeNull();
    expect(controller.getSnapshot().lastError).toBeNull();

    // 3. Reconnect -> manual-disconnect -> signed-out via nimi:state-change still clears accountLabel & purges cleanly
    controller.handleScopeConnected(scope, "acct-revoke-signout");
    const purgeSpy = vi.fn();
    const unsub = onWellnessPurge(purgeSpy);
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: null,
          viewKey: null,
          retained: false,
          reason: "manual-disconnect",
        },
      }),
    );
    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().accountKey).toBeNull();

    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: { status: "signed-out" },
            runtime: { status: "disconnected", reason: "signed-out" },
            busy: "none",
            issue: null,
            revoked: false,
            view: null,
          },
        },
      }),
    );
    unsub();

    expect(controller.getSnapshot().accountLabel).toBeNull();
    expect(controller.getSnapshot().revoked).toBe(false);
    expect(partitionEvents.some((ev) => ev.kind === "account-cleared")).toBe(
      true,
    );
  });

  it("purges account-scoped storage and isolates cross-account viewKey transitions", async () => {
    const storeA = createInMemoryRuntimeStorage();
    const storeB = createInMemoryRuntimeStorage();
    const { scope: scopeA } = createMockScope("view-A", storeA.api);
    const { scope: scopeB } = createMockScope("view-B", storeB.api);

    // Seed guest storage + Account A isolated storage
    await storage.set.cycles([localCycle]);
    await storage.account.setCycles("account:A", [backedUpCycle]);
    await storage.account.setCycles("account:C", [localCycle]);
    expect(await storage.account.getCycles("account:A")).toEqual([
      backedUpCycle,
    ]);

    const partitionEvents: PeriSessionPartitionEvent[] = [];
    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => ({
        cycles: [backedUpCycle],
        maxNumberOfDisplayedCycles: 6,
      }),
      applyState: vi.fn(),
      onSessionPartitionChange: (ev) => {
        partitionEvents.push(ev);
      },
    });

    const shell = createFakeShell(scopeA);
    Object.defineProperty(shell, "snapshot", {
      value: { identity: { status: "signed-in", user: { accountId: "A" } } },
    });
    controller.attachShell(shell);

    const purgeSpy = vi.fn();
    const unsub = onWellnessPurge(purgeSpy);

    // Cross-account switch view-A -> view-B
    Object.defineProperty(shell, "snapshot", {
      value: { identity: { status: "signed-in", user: { accountId: "B" } } },
    });
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: scopeB,
          viewKey: "view-B",
          retained: false,
          reason: "connected",
        },
      }),
    );
    unsub();

    await vi.waitFor(async () => {
      expect(await storage.account.getCycles("account:A")).toBeNull();
    });

    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().viewKey).toBe("view-B");
    expect(controller.getSnapshot().accountKey).toBe("account:B");
    expect(controller.getSnapshot().lastConfirmedAt).toBeNull();
    expect(controller.getSnapshot().remoteSummary).toBeNull();
    expect(partitionEvents).toContainEqual({
      kind: "account-connected",
      accountKey: "account:B",
      viewKey: "view-B",
      switchedAccount: true,
    });
    // Untouched guest local storage remains strictly separate and intact
    expect(await storage.getUnsafe.cycles()).toEqual([localCycle]);
    expect(await storage.account.getCycles("account:C")).toEqual([localCycle]);
  });

  it("uses isNimiStorageNotFoundError for Electron and gRPC not-found errors and rethrows other errors", async () => {
    const carrierErrors = [
      Object.assign(new Error("Electron bridge missing doc"), {
        code: "not-found",
      }),
      Object.assign(new Error("Remote storage entry missing"), {
        reasonCode: "APP_STORAGE_ENTRY_NOT_FOUND",
      }),
      Object.assign(new Error("gRPC NOT_FOUND"), { grpcCode: 5 }),
    ];

    for (const notFoundErr of carrierErrors) {
      const storageMock = {
        readJson: vi.fn().mockRejectedValue(notFoundErr),
        assets: { read: vi.fn() },
      } as unknown as Pick<
        NimiAppScope["client"]["storage"],
        "readJson" | "assets"
      >;
      await expect(readPeriBackup(storageMock)).resolves.toBeNull();
    }

    const permissionErr = Object.assign(new Error("Permission denied"), {
      code: "PERMISSION_DENIED",
    });
    const failingStorage = {
      readJson: vi.fn().mockRejectedValue(permissionErr),
      assets: { read: vi.fn() },
    } as unknown as Pick<
      NimiAppScope["client"]["storage"],
      "readJson" | "assets"
    >;
    await expect(readPeriBackup(failingStorage)).rejects.toThrow(
      "Permission denied",
    );
  });

  it("returns connection-required quietly without error state when requireNimiRuntime blocks storage calls", async () => {
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({
        ok: false,
        reason: "disconnected",
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
      }),
    );

    const controller = new NimiPeriSyncController();
    const backupRes = await controller.backupToNimiPc();
    expect(backupRes).toBe("connection-required");
    expect(controller.getSnapshot().status).toBe("idle");
    expect(controller.getSnapshot().lastError).toBeNull();

    const restoreRes = await controller.restoreFromNimiPc();
    expect(restoreRes).toBe("connection-required");
    expect(controller.getSnapshot().status).toBe("idle");
    expect(controller.getSnapshot().lastError).toBeNull();
  });

  it("checks wellness slot readiness via official isNimiSlotReady helper", () => {
    const makeShell = (slot: unknown) =>
      ({
        getSlotState: (slotId: string) =>
          slotId === WELLNESS_SLOT_ID ? slot : null,
      }) as unknown as NimiShellElement;

    expect(isWellnessSlotReady(null)).toBe(false);
    expect(
      isWellnessSlotReady(
        makeShell({
          slotId: WELLNESS_SLOT_ID,
          capabilityContract: "text.generate",
          label: "Private Wellness Reflection",
          modelName: "qwen2.5:3b",
          source: "local",
          posture: "local-configured",
          ready: true,
          localOnly: true,
        }),
      ),
    ).toBe(true);
    expect(
      isWellnessSlotReady(
        makeShell({
          slotId: WELLNESS_SLOT_ID,
          capabilityContract: "text.generate",
          label: "Private Wellness Reflection",
          modelName: "",
          source: "unset",
          posture: "unconfigured",
          ready: false,
          localOnly: true,
        }),
      ),
    ).toBe(false);
  });

  it("round-trips oversized backup payloads through Runtime assets with SHA-256 verification", async () => {
    const store = createInMemoryRuntimeStorage();
    const manyCycles: Cycle[] = Array.from({ length: 3500 }, (_, i) => ({
      cycleLength: 28,
      periodLength: 5,
      startDate: `2020-01-01T00:00:00.000Z-${i}`,
    }));

    const payload: PeriBackupPayload = {
      format: "peri.nimi-backup/v1",
      schemaVersion: 1,
      revision: 3,
      updatedAt: "2026-04-03T12:00:00.000Z",
      clientId: "test-client",
      summary: {
        cycleCount: manyCycles.length,
        maxNumberOfDisplayedCycles: 24,
      },
      data: { cycles: manyCycles, maxNumberOfDisplayedCycles: 24 },
    };

    const writeRes = await writePeriBackup(store.api, payload);
    expect(writeRes.storedVia).toBe("assets");

    const readBack = await readPeriBackup(store.api);
    expect(readBack?.summary.cycleCount).toBe(3500);
    expect(readBack?.data.cycles[0].startDate).toBe(manyCycles[0].startDate);
  });

  it("keeps Desktop (scope-backed view) consistent across nimi:scope-change + same-tick nimi:state-change and connection-1 -> connection-2 without comparing identity-1", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope: scope1 } = createMockScope("connection-1", store.api);
    const { scope: scope2 } = createMockScope("connection-2", store.api);
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope: scope1 }),
    );

    const desktopSnapshot1 = {
      webView: null,
      pendingRevocation: false,
      identity: {
        status: "signed-in" as const,
        user: { displayName: "Ada", handle: "@ada", accountId: "acct-ada" },
        viewKey: "identity-1",
        signal: new AbortController().signal,
      },
      runtime: { status: "connected" as const, scope: scope1 },
      busy: "none" as const,
      issue: null,
      revoked: false,
      view: { viewKey: scope1.viewKey, scope: scope1 },
    };

    expect(resolveStableViewKey(desktopSnapshot1, scope1)).toBe("connection-1");
    expect(resolveStableViewKey(desktopSnapshot1, scope1, "connection-1")).toBe(
      "connection-1",
    );

    const shell = createFakeShell(null);
    Object.defineProperty(shell, "snapshot", {
      value: desktopSnapshot1,
      writable: true,
      configurable: true,
    });

    const partitionEvents: PeriSessionPartitionEvent[] = [];
    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => ({
        cycles: [localCycle],
        maxNumberOfDisplayedCycles: 6,
      }),
      applyState: vi.fn(),
      onSessionPartitionChange: (ev) => {
        partitionEvents.push(ev);
      },
    });
    controller.attachShell(shell);

    const purgeSpy = vi.fn();
    const unsubPurge = onWellnessPurge(purgeSpy);

    // Desktop connect: nimi:scope-change + same-tick nimi:state-change (view: null, identity.viewKey: "identity-1", scope.viewKey: "connection-1")
    Object.defineProperty(shell, "scope", {
      value: scope1,
      writable: true,
      configurable: true,
    });
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: scope1,
          viewKey: "connection-1",
          retained: false,
          reason: "connected",
        },
      }),
    );
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: { snapshot: desktopSnapshot1 },
      }),
    );

    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().viewKey).toBe("connection-1");
    expect(controller.getSnapshot().accountKey).toBe("account:acct-ada");
    expect(await controller.backupToNimiPc()).toBe("backed-up");
    const confirmedAt = controller.getSnapshot().lastConfirmedAt;
    expect(confirmedAt).not.toBeNull();

    // Same Desktop user refreshes connection-1 -> connection-2 (view still null): must NOT false-trigger cross-account purge!
    const desktopSnapshot2 = {
      ...desktopSnapshot1,
      runtime: { status: "connected" as const, scope: scope2 },
      view: { viewKey: scope2.viewKey, scope: scope2 },
    };
    Object.defineProperty(shell, "scope", {
      value: scope2,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(shell, "snapshot", {
      value: desktopSnapshot2,
      writable: true,
      configurable: true,
    });
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: scope2,
          viewKey: "connection-2",
          retained: false,
          reason: "connected",
        },
      }),
    );
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: { snapshot: desktopSnapshot2 },
      }),
    );
    unsubPurge();

    expect(purgeSpy).not.toHaveBeenCalled();
    expect(controller.getSnapshot().connected).toBe(true);
    expect(controller.getSnapshot().viewKey).toBe("connection-2");
    expect(controller.getSnapshot().accountKey).toBe("account:acct-ada");
    expect(controller.getSnapshot().lastConfirmedAt).toBe(confirmedAt);
    expect(
      partitionEvents.some(
        (ev) => ev.kind === "account-connected" && ev.switchedAccount,
      ),
    ).toBe(false);
  });

  it("checks snapshot.Shell revocation FIRST and clears revocation latch only on explicit signed-out", async () => {
    const allSixCodes = [
      "RUNTIME_CLIENT_SOURCE_PAUSED",
      "RUNTIME_CLIENT_NOT_ADMITTED",
      "SOURCE_NOT_ALLOWED",
      "RUNTIME_CLIENT_CONTEXT_INVALID",
      "PRIMARY_RUNTIME_BINDING_CHANGED",
      "RUNTIME_CLIENT_SOURCE_CHANGED",
    ] as const;

    for (const code of allSixCodes) {
      expect(
        isSnapshotRevoked({
          webView: null,
          pendingRevocation: false,
          identity: {
            status: "signed-in",
            user: null,
            viewKey: "identity-1",
            signal: new AbortController().signal,
          },
          runtime: { status: "disconnected" },
          busy: "none",
          issue: { area: "runtime", message: "Revoked", reasonCode: code },
          revoked: true,
          view: null,
        }),
      ).toBe(true);
    }

    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("connection-1", store.api);
    setRequireRuntimeOverride(vi.fn().mockResolvedValue({ ok: true, scope }));

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => ({
        cycles: [backedUpCycle],
        maxNumberOfDisplayedCycles: 6,
      }),
      applyState: vi.fn(),
    });

    const shell = createFakeShell(scope);
    Object.defineProperty(shell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: "signed-in",
          user: { displayName: "Ada", handle: "@ada", accountId: "acct-ada" },
          viewKey: "identity-1",
          signal: new AbortController().signal,
        },
        runtime: { status: "connected", scope },
        busy: "none",
        issue: null,
        revoked: false,
        view: { viewKey: "web-1-1", scope },
      },
      writable: true,
      configurable: true,
    });
    controller.attachShell(shell);

    // 1. Test every one of the Shell revocation + revoked via nimi:state-change
    for (const code of allSixCodes) {
      await storage.account.setCycles("account:acct-ada", [backedUpCycle]);
      controller.handleScopeConnected(scope, "web-1-1", "account:acct-ada");
      expect(controller.getSnapshot().revoked).toBe(false);

      const purgeSpy = vi.fn();
      const unsub = onWellnessPurge(purgeSpy);
      // Even when identity is already signed-out on the same tick, revocation MUST win and latch revoked: true!
      shell.dispatchEvent(
        new CustomEvent("nimi:state-change", {
          detail: {
            snapshot: {
              webView: null,
              pendingRevocation: false,
              identity: { status: "signed-out" },
              runtime: { status: "disconnected" },
              busy: "none",
              issue: {
                area: "runtime",
                message: "Access revoked",
                reasonCode: code,
              },
              revoked: true,
              view: null,
            },
          },
        }),
      );
      unsub();

      expect(purgeSpy).toHaveBeenCalledTimes(1);
      expect(controller.getSnapshot().revoked).toBe(true);
      expect(controller.getSnapshot().accountKey).toBeNull();
      expect(controller.getSnapshot().viewKey).toBeNull();
      expect(await storage.account.getCycles("account:acct-ada")).toBeNull();
    }

    // 2. Test revoked: true (with identity signed-out AND signed-in) keeps revoked latched
    await storage.account.setCycles("account:acct-ada", [backedUpCycle]);
    controller.handleScopeConnected(scope, "web-1-1", "account:acct-ada");
    shell.dispatchEvent(
      new CustomEvent("nimi:revoked", {
        detail: { reasonCode: "RUNTIME_CLIENT_SOURCE_PAUSED" },
      }),
    );
    // Same-tick nimi:state-change with revoked: true + signed-out must NOT clear revoked!
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: { status: "signed-out" },
            runtime: { status: "disconnected" },
            busy: "none",
            issue: null,
            revoked: true,
            view: null,
          },
        },
      }),
    );
    expect(controller.getSnapshot().revoked).toBe(true);
    expect(controller.getSnapshot().accountKey).toBeNull();
    expect(await storage.account.getCycles("account:acct-ada")).toBeNull();

    // Same-tick unexpectedSignOut nimi:state-change without runtime.reason === 'signed-out' also preserves revoked latch
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: { status: "signed-out" },
            runtime: { status: "disconnected" },
            busy: "none",
            issue: null,
            revoked: false,
            view: null,
          },
        },
      }),
    );
    expect(controller.getSnapshot().revoked).toBe(true);

    // 3. Explicit nimi:state-change-only signed-out (runtime.reason === 'signed-out', revoked: false, issue: null)
    // clears revocation latch AND private state!
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: { status: "signed-out" },
            runtime: { status: "disconnected", reason: "signed-out" },
            busy: "none",
            issue: null,
            revoked: false,
            view: null,
          },
        },
      }),
    );
    expect(controller.getSnapshot().revoked).toBe(false);
    expect(controller.getSnapshot().accountLabel).toBeNull();
    expect(controller.getSnapshot().accountKey).toBeNull();
    expect(controller.getSnapshot().viewKey).toBeNull();
  });

  it("deduplicates same-tick manual-disconnect events and purges accountLabel on subsequent nimi:state-change-only explicit signed-out", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("connection-1", store.api);
    await storage.set.cycles([localCycle]);
    await storage.account.setCycles("account:acct-ada", [backedUpCycle]);

    const partitionEvents: PeriSessionPartitionEvent[] = [];
    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => ({
        cycles: [backedUpCycle],
        maxNumberOfDisplayedCycles: 6,
      }),
      applyState: vi.fn(),
      onSessionPartitionChange: (ev) => {
        partitionEvents.push(ev);
      },
    });

    const shell = createFakeShell(scope);
    Object.defineProperty(shell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: "signed-in",
          user: { displayName: "Ada", handle: "@ada", accountId: "acct-ada" },
          viewKey: "identity-1",
          signal: new AbortController().signal,
        },
        runtime: { status: "connected", scope },
        busy: "none",
        issue: null,
        revoked: false,
        view: { viewKey: "web-1-1", scope },
      },
      writable: true,
      configurable: true,
    });
    controller.attachShell(shell);
    expect(controller.getSnapshot().accountLabel).toBe("Ada");

    const purgeSpy = vi.fn();
    const unsub = onWellnessPurge(purgeSpy);

    // Exact @nimiplatform/app-shell@0.28.0 manual-disconnect event sequence:
    // 1. nimi:scope-change(manual-disconnect)
    // 2. nimi:disconnected({ manual: true, retained: false })
    // 3. nimi:state-change(signed-in, runtime.reason: manual-disconnect)
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: {
          scope: null,
          viewKey: null,
          retained: false,
          reason: "manual-disconnect",
        },
      }),
    );
    shell.dispatchEvent(
      new CustomEvent("nimi:disconnected", {
        detail: { manual: true, retained: false },
      }),
    );
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: {
              status: "signed-in",
              user: {
                displayName: "Ada",
                handle: "@ada",
                accountId: "acct-ada",
              },
              viewKey: "identity-1",
              signal: new AbortController().signal,
            },
            runtime: { status: "disconnected", reason: "manual-disconnect" },
            busy: "none",
            issue: null,
            revoked: false,
            view: null,
          },
        },
      }),
    );

    // Deduplicated to 1 purge; account storage wiped; guest storage intact; identity label still signed-in
    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().accountKey).toBeNull();
    expect(controller.getSnapshot().accountLabel).toBe("Ada");
    expect(await storage.account.getCycles("account:acct-ada")).toBeNull();
    expect(await storage.getUnsafe.cycles()).toEqual([localCycle]);

    // 4. Subsequent explicit sign-out fires ONLY nimi:state-change (no nimi:scope-change!)
    shell.dispatchEvent(
      new CustomEvent("nimi:state-change", {
        detail: {
          snapshot: {
            webView: null,
            pendingRevocation: false,
            identity: { status: "signed-out" },
            runtime: { status: "disconnected", reason: "signed-out" },
            busy: "none",
            issue: null,
            revoked: false,
            view: null,
          },
        },
      }),
    );
    unsub();

    expect(purgeSpy).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().accountLabel).toBeNull();
    expect(controller.getSnapshot().revoked).toBe(false);
    expect(
      partitionEvents.filter((ev) => ev.kind === "account-cleared").length,
    ).toBe(2);
    expect(await storage.getUnsafe.cycles()).toEqual([localCycle]);
  });
});
