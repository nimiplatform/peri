import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NimiAppScope, NimiShellElement } from "@nimiplatform/app-shell";
import type { Cycle } from "../data/ICycle";
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  setRequireRuntimeOverride,
} from "../nimi/env";
import {
  NimiPeriSyncController,
  PERI_BACKUP_JSON_PATH,
  readPeriBackup,
  writePeriBackup,
  type PeriBackupData,
  type PeriBackupPayload,
} from "../nimi/storage-sync";
import { onWellnessPurge } from "../nimi/wellness";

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
        const err = Object.assign(new Error("Not found"), {
          code: "NOT_FOUND",
          status: 404,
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
          throw Object.assign(new Error("Not found"), { status: 404 });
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
): { scope: NimiAppScope; abortController: AbortController } {
  const abortController = new AbortController();
  const scope = {
    viewKey,
    signal: abortController.signal,
    client: {
      storage: storageApi,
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

const guestCycle: Cycle = {
  cycleLength: 28,
  periodLength: 5,
  startDate: "2026-03-01T00:00:00.000Z",
};

const accountCycle: Cycle = {
  cycleLength: 30,
  periodLength: 6,
  startDate: "2026-04-01T00:00:00.000Z",
};

describe("Peri Nimi PC Private Health Backup & Strict Guest Isolation", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setRequireRuntimeOverride(null);
  });

  it("backs up and restores cycles explicitly via peri/v1/cycles.json", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("acct-1", store.api);
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    let appState: PeriBackupData = {
      cycles: [guestCycle],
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

    const saved = await controller.backupToNimiPc();
    expect(saved).toBe(true);
    expect(store.jsonDocs.has(PERI_BACKUP_JSON_PATH)).toBe(true);
    expect(controller.getSnapshot().syncState).toBe("confirmed");
    expect(controller.getSnapshot().remoteSummary?.cycleCount).toBe(1);

    // Clear local state and explicitly restore from Nimi PC
    appState = { cycles: [], maxNumberOfDisplayedCycles: 6 };
    const restored = await controller.restoreFromNimiPc();
    expect(restored).toBe("restored");
    expect(appState.cycles).toEqual([guestCycle]);
  });

  it("never silently merges non-empty guest cycles on connect, and restores stashed guest cycles after revocation", async () => {
    const store = createInMemoryRuntimeStorage();
    const remotePayload: PeriBackupPayload = {
      format: "peri.nimi-backup/v1",
      schemaVersion: 1,
      revision: 2,
      updatedAt: "2026-04-02T10:00:00.000Z",
      clientId: "other-device",
      summary: { cycleCount: 1, maxNumberOfDisplayedCycles: 6 },
      data: {
        cycles: [accountCycle],
        maxNumberOfDisplayedCycles: 6,
        theme: "basic",
        language: "en",
      },
    };
    await writePeriBackup(store.api, remotePayload);

    let appState: PeriBackupData = {
      cycles: [guestCycle],
      maxNumberOfDisplayedCycles: 6,
      theme: "basic",
      language: "en",
    };
    const clearFlags: boolean[] = [];

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: (next, opts) => {
        clearFlags.push(Boolean(opts?.clearCyclesKeyWhenEmpty));
        appState = { ...next, cycles: [...next.cycles] };
      },
    });

    const { scope } = createMockScope("acct-1", store.api);
    const shell = createFakeShell(null);
    controller.attachShell(shell);

    await controller.handleScopeConnected(scope, "acct-1");

    // Must ask explicitly instead of merging silently!
    expect(controller.getSnapshot().syncState).toBe("needs-guest-decision");
    expect(controller.getSnapshot().pendingGuestDecision?.guestCycleCount).toBe(
      1,
    );
    expect(appState.cycles).toEqual([guestCycle]);

    // User chooses: load Nimi PC backup and stash guest cycles separately
    await controller.loadRemoteBackupAndStashGuest();
    expect(controller.getSnapshot().workspaceOwner).toBe("nimi-account");
    expect(controller.getSnapshot().syncState).toBe("confirmed");
    expect(appState.cycles).toEqual([accountCycle]);

    // On nimi:revoked, authenticated health data is IMMEDIATELY purged and wellness purge emits
    const purgeSpy = vi.fn();
    const unsubPurge = onWellnessPurge(purgeSpy);
    shell.dispatchEvent(new CustomEvent("nimi:revoked"));
    await vi.waitFor(() => {
      expect(appState.cycles).toEqual([guestCycle]);
    });
    unsubPurge();

    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().workspaceOwner).toBe("guest");
    expect(controller.getSnapshot().syncState).toBe("guest-local");
    expect(clearFlags.at(-1)).toBe(true);
  });

  it("purges authenticated cycles to empty state on nimi:scope-change (scope: null) when no guest stash existed", async () => {
    const store = createInMemoryRuntimeStorage();
    const remotePayload: PeriBackupPayload = {
      format: "peri.nimi-backup/v1",
      schemaVersion: 1,
      revision: 1,
      updatedAt: "2026-04-02T10:00:00.000Z",
      clientId: "other-device",
      summary: { cycleCount: 1, maxNumberOfDisplayedCycles: 6 },
      data: {
        cycles: [accountCycle],
        maxNumberOfDisplayedCycles: 6,
      },
    };
    await writePeriBackup(store.api, remotePayload);

    let appState: PeriBackupData = {
      cycles: [],
      maxNumberOfDisplayedCycles: 6,
    };

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: (next) => {
        appState = { ...next, cycles: [...next.cycles] };
      },
    });

    const { scope } = createMockScope("acct-2", store.api);
    const shell = createFakeShell(scope);
    controller.attachShell(shell);

    await vi.waitFor(() => {
      expect(controller.getSnapshot().syncState).toBe("confirmed");
    });
    expect(appState.cycles).toEqual([accountCycle]);

    // Simulate sign-out scope loss
    Object.defineProperty(shell, "snapshot", {
      value: { identity: { status: "signed-out", user: null } },
      configurable: true,
    });
    shell.dispatchEvent(
      new CustomEvent("nimi:scope-change", {
        detail: { scope: null, viewKey: null },
      }),
    );

    await vi.waitFor(() => {
      expect(controller.getSnapshot().workspaceOwner).toBe("guest");
    });
    expect(appState.cycles).toEqual([]);
  });

  it("marks disconnected-unsynced on temporary disconnect and never claims saved when connection is blocked", async () => {
    const store = createInMemoryRuntimeStorage();
    const { scope } = createMockScope("acct-3", store.api);

    let appState: PeriBackupData = {
      cycles: [],
      maxNumberOfDisplayedCycles: 6,
    };

    const controller = new NimiPeriSyncController();
    controller.bindAppBridge({
      getState: () => appState,
      applyState: (next) => {
        appState = { ...next, cycles: [...next.cycles] };
      },
    });

    const shell = createFakeShell(null);
    controller.attachShell(shell);
    await controller.handleScopeConnected(scope, "acct-3");

    // Temporary disconnect (retained: true)
    shell.dispatchEvent(
      new CustomEvent("nimi:disconnected", {
        detail: { manual: false, retained: true },
      }),
    );
    await vi.waitFor(() => {
      expect(controller.getSnapshot().syncState).toBe("disconnected-unsynced");
    });

    // Attempting backup while disconnected invokes requireNimiRuntime and stays unsaved when blocked
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({
        ok: false,
        reason: "disconnected",
        reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
        prompted: true,
      }),
    );
    const ok = await controller.backupToNimiPc();
    expect(ok).toBe(false);
    expect(controller.getSnapshot().syncState).not.toBe("confirmed");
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
