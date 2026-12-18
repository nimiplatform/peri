import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";
import type { Cycle } from "../data/ICycle";
import {
  isWellnessSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  setRequireRuntimeOverride,
  WELLNESS_SLOT_ID,
} from "../nimi/env";
import {
  classifyScopeLoss,
  NimiPeriSyncController,
  PERI_BACKUP_JSON_PATH,
  readPeriBackup,
  writePeriBackup,
  type PeriBackupData,
  type PeriBackupPayload,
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
    readJson: vi.fn(async (path: string) => {
      if (!jsonDocs.has(path)) {
        const err = Object.assign(new Error("Entry not found"), {
          code: "not-found",
        });
        throw err;
      }
      return { value: jsonDocs.get(path) };
    }),
    writeJson: vi.fn(async (path: string, value: unknown) => {
      jsonDocs.set(path, structuredClone(value));
    }),
    assets: {
      write: vi.fn(
        async (req: { relativePath: string; body: Uint8Array }) => {
          const copy = new Uint8Array(req.body.byteLength);
          copy.set(req.body);
          const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
          const hex = [...new Uint8Array(digest)]
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
          const sha256 = `sha256:${hex}`;
          assetBlobs.set(req.relativePath, { bytes: copy, sha256 });
          return { sha256, sizeBytes: copy.byteLength };
        },
      ),
      read: vi.fn(async (req: { relativePath: string }) => {
        const entry = assetBlobs.get(req.relativePath);
        if (!entry) {
          throw Object.assign(new Error("Not found"), { code: "not-found" });
        }
        return {
          body: (async function* () {
            yield entry.bytes;
          })(),
        };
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
    const { scope } = createMockScope("acct-transient", store.api, streamTurnSpy);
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
    expect(classifyScopeLoss({ retained: false })).toBe("sign-out-or-revoked");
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
      summary: { cycleCount: manyCycles.length, maxNumberOfDisplayedCycles: 24 },
      data: { cycles: manyCycles, maxNumberOfDisplayedCycles: 24 },
    };

    const writeRes = await writePeriBackup(store.api, payload);
    expect(writeRes.storedVia).toBe("assets");

    const readBack = await readPeriBackup(store.api);
    expect(readBack?.summary.cycleCount).toBe(3500);
    expect(readBack?.data.cycles[0].startDate).toBe(manyCycles[0].startDate);
  });
});
