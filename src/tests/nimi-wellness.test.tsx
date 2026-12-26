import fs from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Preferences } from "@capacitor/preferences";
import type { NimiAppScope } from "@nimiplatform/app-shell";
import type { NimiLocalAppTextTurnEvent } from "@nimiplatform/sdk/app";
import App from "../App";
import TabWellness from "../pages/TabWellness";
import { CyclesContext, SettingsContext, ThemeContext } from "../state/Context";
import type { Cycle } from "../data/ICycle";
import { ACCOUNT_CYCLES_KEY_PREFIX, storage } from "../data/Storage";
import { init as initTranslation } from "../utils/translation";
import { NimiBackupSection } from "../nimi/NimiBackupSection";
import {
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  setRequireRuntimeOverride,
  WELLNESS_SLOT_ID,
} from "../nimi/env";
import {
  abortAllNimiWellnessStreams,
  buildAnonymizedCycleSummary,
  emitWellnessPurge,
  formatAnonymizedWellnessInput,
  getActiveNimiWellnessStreamCount,
  streamWellnessReflection,
} from "../nimi/wellness";
import {
  nimiPeriSync,
  PERI_BACKUP_JSON_PATH,
  type PeriBackupPayload,
} from "../nimi/storage-sync";

function createSampleCycles(): Cycle[] {
  const now = new Date();
  const daysAgo = (days: number): string => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
    return d.toISOString();
  };
  return [
    { cycleLength: 0, periodLength: 5, startDate: daysAgo(10) },
    { cycleLength: 29, periodLength: 5, startDate: daysAgo(39) },
    { cycleLength: 27, periodLength: 4, startDate: daysAgo(66) },
    { cycleLength: 28, periodLength: 5, startDate: daysAgo(94) },
  ];
}

const localAIConfig = {
  get: vi.fn().mockResolvedValue({
    revision: "1",
    effectiveSelections: [
      { capabilityContract: "text.generate", state: "ready", resource: { oneofKind: "local" } },
    ],
  }),
};

function createMockScope(
  streamFactory: (
    input: unknown,
  ) => AsyncIterable<NimiLocalAppTextTurnEvent> & {
    cancel: () => Promise<void>;
  },
): {
  scope: NimiAppScope;
  abortController: AbortController;
  streamTurnSpy: ReturnType<typeof vi.fn>;
} {
  const abortController = new AbortController();
  const streamTurnSpy = vi.fn((input: unknown) =>
    Promise.resolve(streamFactory(input)),
  );
  const scope = {
    viewKey: "acct-test-1",
    signal: abortController.signal,
    client: {
      aiConfig: localAIConfig,
      ai: {
        text: {
          streamTurn: streamTurnSpy,
        },
      },
      storage: {
        readJson: vi.fn(),
        writeJson: vi.fn(),
        assets: {
          read: vi.fn(),
          write: vi.fn(),
        },
      },
    },
  } as unknown as NimiAppScope;
  return { scope, abortController, streamTurnSpy };
}

describe("Peri Nimi Private Wellness Reflection & Privacy Boundaries", () => {
  beforeAll(async () => {
    await initTranslation();
  });

  beforeEach(() => {
    setRequireRuntimeOverride(null);
    abortAllNimiWellnessStreams();
    nimiPeriSync.stop();
  });

  afterEach(() => {
    cleanup();
    setRequireRuntimeOverride(null);
    abortAllNimiWellnessStreams();
    nimiPeriSync.stop();
    document.querySelectorAll("nimi-shell").forEach((el) => el.remove());
  });

  it("passive startup mounts <nimi-shell> once as an empty sibling of #root in index.html, renders zero nag modals/status banners, and NEVER calls requireNimiRuntime automatically", () => {
    const indexHtml = fs.readFileSync(
      path.resolve(process.cwd(), "index.html"),
      "utf-8",
    );
    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const shells = parsed.body.querySelectorAll("nimi-shell");
    const appRoot = parsed.body.querySelector("#root");
    expect(shells.length).toBe(1);
    expect(shells[0].children.length).toBe(0);
    expect(shells[0].parentElement).toBe(parsed.body);
    expect(appRoot?.parentElement).toBe(parsed.body);
    expect(shells[0].contains(appRoot)).toBe(false);

    // Mount <nimi-shell> as an empty sibling on document.body (mirroring index.html)
    const siblingShell = document.createElement("nimi-shell");
    document.body.prepend(siblingShell);

    const requireSpy = vi.fn();
    setRequireRuntimeOverride(requireSpy);

    const { container } = render(<App />);

    // App does not nest an extra <nimi-shell>, guest-import dialog, or Guest Preview banner.
    expect(document.querySelectorAll("nimi-shell").length).toBe(1);
    expect(siblingShell.children.length).toBe(0);
    expect(container.querySelectorAll("nimi-shell").length).toBe(0);
    expect(
      container.querySelector('[data-component="nimi-guest-import-dialog"]'),
    ).toBeNull();
    expect(container.textContent ?? "").not.toMatch(/Guest Preview/i);
    expect(container.textContent ?? "").not.toMatch(/Not connected to Nimi/i);
    expect(requireSpy).not.toHaveBeenCalled();
  });

  it("anonymized wellness summary and formatted prompt NEVER contain raw calendar dates", () => {
    const cycles: Cycle[] = [
      {
        cycleLength: 0,
        periodLength: 5,
        startDate: "2026-04-02T00:00:00.000Z",
      },
      {
        cycleLength: 30,
        periodLength: 5,
        startDate: "2026-03-03T00:00:00.000Z",
      },
      {
        cycleLength: 27,
        periodLength: 4,
        startDate: "2026-02-04T00:00:00.000Z",
      },
    ];

    const summary = buildAnonymizedCycleSummary(cycles, 6);
    expect(summary.trackedCyclesCount).toBe(3);
    expect(summary.completedCyclesCount).toBe(2);
    expect(summary.minCycleLength).toBe(27);
    expect(summary.maxCycleLength).toBe(30);
    expect(summary.cycleVariabilityDays).toBe(3);

    const promptText = formatAnonymizedWellnessInput(
      summary,
      { includeAveragesAndPhase: true, includeRelativeDurations: true },
      "Looking for calm rest ideas.",
      false,
    );

    expect(promptText).toContain("Tracked cycles: 3");
    expect(promptText).toContain("Cycle -1: 30d cycle / 5d period");
    expect(promptText).not.toContain("2026-04-02");
    expect(promptText).not.toContain("2026-03-03");
    expect(promptText).not.toContain("2026-02-04");
    expect(promptText).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
  });

  it("returns quietly on connection-required for both Wellness AI and Nimi PC backup actions without error boxes or notices", async () => {
    const siblingShell = document.createElement("nimi-shell");
    document.body.prepend(siblingShell);
    nimiPeriSync.start();

    const requireSpy = vi.fn().mockResolvedValue({
      ok: false,
      reason: "slot-blocked",
      reasonCode: NIMI_CONNECTION_REQUIRED_REASON_CODE,
      prompted: true,
    });
    setRequireRuntimeOverride(requireSpy);

    const cycles = createSampleCycles();
    const { container, getByTestId, queryByTestId } = render(
      <CyclesContext.Provider value={{ cycles, updateCycles: vi.fn() }}>
        <ThemeContext.Provider value={{ theme: "basic", updateTheme: vi.fn() }}>
          <SettingsContext.Provider
            value={{
              notificationEnabled: false,
              updateNotificationEnabled: vi.fn(),
              maxNumberOfDisplayedCycles: 6,
              updateMaxNumberOfDisplayedCycles: vi.fn(),
            }}
          >
            <TabWellness />
          </SettingsContext.Provider>
        </ThemeContext.Provider>
      </CyclesContext.Provider>,
    );

    // Non-medical disclaimer, model options, local-storage disclosure, and model pill are visible; no Guest Preview banner.
    expect(getByTestId("wellness-non-medical-notice")).toBeTruthy();
    expect(getByTestId("wellness-model-badge")).toBeTruthy();
    expect(getByTestId("nimi-local-storage-disclosure-card")).toBeTruthy();
    expect(
      document.querySelector(`nimi-model-pill[slot-id="${WELLNESS_SLOT_ID}"]`),
    ).not.toBeNull();
    expect(container.textContent ?? "").not.toMatch(/Guest Preview/i);
    expect(container.textContent ?? "").not.toMatch(/Not connected to Nimi/i);
    expect(container.textContent ?? "").not.toMatch(/Disconnected/i);

    fireEvent.click(getByTestId("wellness-generate-btn"));

    await vi.waitFor(() => {
      expect(requireSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "ai",
          slotId: WELLNESS_SLOT_ID,
        }),
      );
    });

    // Completely silent on connection-required: zero error or notice banners.
    expect(queryByTestId("wellness-error-box")).toBeNull();
    expect(queryByTestId("wellness-output-card")).toBeNull();

    // Backup button also renders cleanly (no status nag) and returns silently on connection-required.
    fireEvent.click(getByTestId("nimi-backup-save-card"));
    await vi.waitFor(() => {
      expect(requireSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: "storage" }),
      );
    });
    expect(queryByTestId("nimi-backup-error-card")).toBeNull();
    expect(queryByTestId("nimi-backup-feedback-card")).toBeNull();
  });

  it("streams wellness reflection via slotId='wellness', supports cancellation, and purges output on sign-out", async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const { scope, streamTurnSpy } = createMockScope(() => {
      const iterable: AsyncIterable<NimiLocalAppTextTurnEvent> & {
        cancel: () => Promise<void>;
      } = {
        cancel: cancelSpy,
        async *[Symbol.asyncIterator]() {
          yield {
            type: "delta",
            sequence: "1",
            traceId: "trace-1",
            itemIndex: 0,
            text: "Cycle summary: ",
          };
          await secondChunkGate;
          yield {
            type: "delta",
            sequence: "2",
            traceId: "trace-1",
            itemIndex: 0,
            text: "regular 27-29 day pattern.",
          };
          yield {
            type: "completed",
            sequence: "3",
            traceId: "trace-1",
          } as NimiLocalAppTextTurnEvent;
        },
      };
      return iterable;
    });

    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    const cycles = createSampleCycles();
    const { getByTestId, queryByTestId } = render(
      <CyclesContext.Provider value={{ cycles, updateCycles: vi.fn() }}>
        <ThemeContext.Provider value={{ theme: "basic", updateTheme: vi.fn() }}>
          <SettingsContext.Provider
            value={{
              notificationEnabled: false,
              updateNotificationEnabled: vi.fn(),
              maxNumberOfDisplayedCycles: 6,
              updateMaxNumberOfDisplayedCycles: vi.fn(),
            }}
          >
            <TabWellness />
          </SettingsContext.Provider>
        </ThemeContext.Provider>
      </CyclesContext.Provider>,
    );

    fireEvent.click(getByTestId("wellness-generate-btn"));

    await vi.waitFor(() => {
      expect(queryByTestId("wellness-error-box")).toBeNull();
      expect(
        queryByTestId("wellness-output-card")?.textContent ?? "",
      ).toContain("Cycle summary:");
    });

    expect(streamTurnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { slotId: WELLNESS_SLOT_ID, expectedRevision: "1" },
        routePolicy: "local-only",
      }),
    );

    // Finish streaming cleanly
    releaseSecondChunk();
    await vi.waitFor(() => {
      expect(
        queryByTestId("wellness-output-card")?.textContent ?? "",
      ).toContain("regular 27-29 day pattern.");
    });
    expect(getActiveNimiWellnessStreamCount()).toBe(0);

    // Sign-out / revocation purge immediately removes sensitive health output from UI memory
    act(() => {
      emitWellnessPurge();
    });
    await vi.waitFor(() => {
      expect(queryByTestId("wellness-output-card")).toBeNull();
    });
  });

  it("cancels an in-flight wellness stream cleanly via AbortSignal", async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((resolve) => {
      releaseWait = resolve;
    });

    const { scope } = createMockScope(() => ({
      cancel: cancelSpy,
      async *[Symbol.asyncIterator]() {
        yield {
          type: "delta",
          sequence: "1",
          traceId: "trace-2",
          itemIndex: 0,
          text: "Partial ",
        };
        await waitGate;
        yield {
          type: "delta",
          sequence: "2",
          traceId: "trace-2",
          itemIndex: 0,
          text: "should not appear",
        };
      },
    }));

    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    const controller = new AbortController();
    const summary = buildAnonymizedCycleSummary(createSampleCycles(), 6);
    const pending = streamWellnessReflection({
      mode: "doctor-visit-prep",
      summary,
      scope: { includeAveragesAndPhase: true, includeRelativeDurations: false },
      personalNote: "",
      signal: controller.signal,
    });

    await vi.waitFor(() => {
      expect(getActiveNimiWellnessStreamCount()).toBe(1);
    });

    controller.abort();
    releaseWait();

    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(cancelSpy).toHaveBeenCalled();
    expect(getActiveNimiWellnessStreamCount()).toBe(0);
  });

  it("requires fresh cloud consent and binds each confirmed request to its revision", async () => {
    const controller = new AbortController();
    const selection = {
      state: "ready",
      capabilityContract: "text.generate",
      resource: {
        oneofKind: "cloud",
        cloud: {
          connector: { provider: "provider-a", label: "My endpoint" },
          target: { target: { modelId: "model-a" } },
        },
      },
    };
    const get = vi.fn().mockResolvedValue({
      revision: "3",
      effectiveSelections: [selection],
    });
    const streamTurn = vi.fn().mockResolvedValue({
      cancel: vi.fn(),
      async *[Symbol.asyncIterator]() { yield { type: "completed" }; },
    });
    const runtime = {
      ok: true,
      scope: {
        signal: controller.signal,
        client: { aiConfig: { get }, ai: { text: { streamTurn } } },
      },
    };
    setRequireRuntimeOverride(vi.fn().mockResolvedValue(runtime));
    const run = () => streamWellnessReflection({
      mode: "trend-summary",
      summary: buildAnonymizedCycleSummary(createSampleCycles(), 6),
      scope: { includeAveragesAndPhase: true, includeRelativeDurations: false },
      personalNote: "A private note",
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    try {
      get.mockResolvedValueOnce({
        revision: "2",
        effectiveSelections: [{ ...selection, state: "blocked" }],
      });
      expect((await run()).status).toBe("error");
      expect(confirm).not.toHaveBeenCalled();
      expect((await run()).status).toBe("cancelled");
      expect(streamTurn).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("personal note"));
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("provider-a (My endpoint) · model-a"));
      expect((await run()).status).toBe("completed");
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledWith({ slotId: "wellness" });
      expect(streamTurn.mock.calls[0][0].selection).toEqual({
        slotId: "wellness",
        expectedRevision: "3",
      });
      expect(streamTurn.mock.calls[0][0].routePolicy).toBeUndefined();

      get.mockImplementationOnce(async () => {
        controller.abort();
        return { revision: "4", effectiveSelections: [selection] };
      });
      expect((await run()).status).toBe("cancelled");
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(streamTurn).toHaveBeenCalledTimes(1);
    } finally {
      confirm.mockRestore();
    }
  });

  it("surfaces actionable error when AI stream emits failed event", async () => {
    const { scope } = createMockScope(() => ({
      cancel: vi.fn().mockResolvedValue(undefined),
      async *[Symbol.asyncIterator]() {
        yield Promise.resolve({
          type: "failed",
          reasonCode: "ROUTE_POLICY_CONSTRAINT_LOCAL_ONLY",
          actionHint: "Select an on-device model in Nimi Center.",
        } as unknown as NimiLocalAppTextTurnEvent);
      },
    }));

    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope, prompted: false }),
    );

    const summary = buildAnonymizedCycleSummary(createSampleCycles(), 6);
    const result = await streamWellnessReflection({
      mode: "phase-self-care",
      summary,
      scope: { includeAveragesAndPhase: true, includeRelativeDurations: false },
      personalNote: "",
    });

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.message).toContain("ROUTE_POLICY_CONSTRAINT_LOCAL_ONLY");
    }
  });

  it("shows clear local-storage disclosure in menu/card backup UI and Welcome modal without prefilling or status nags", () => {
    window.localStorage.clear();
    const siblingShell = document.createElement("nimi-shell");
    document.body.prepend(siblingShell);
    nimiPeriSync.start();

    const { container, getByTestId } = render(
      <ThemeContext.Provider value={{ theme: "basic", updateTheme: vi.fn() }}>
        <NimiBackupSection variant="menu" />
        <NimiBackupSection variant="card" />
      </ThemeContext.Provider>,
    );
    expect(
      getByTestId("nimi-local-storage-disclosure-menu").textContent ?? "",
    ).toMatch(/local storage/i);
    expect(
      getByTestId("nimi-local-storage-disclosure-card").textContent ?? "",
    ).toMatch(/local storage/i);
    expect(container.textContent ?? "").not.toMatch(
      /Guest Preview|Not connected to Nimi|Disconnected/i,
    );

    const welcomeSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/modals/WelcomeModal.tsx"),
      "utf-8",
    );
    expect(welcomeSource).toContain("welcome-local-storage-disclosure");
  });

  it("preserves synthetic guest calendar on reopen, never auto-uploads, and strictly isolates personal records on sign-out, revocation, and cross-account switch", async () => {
    window.localStorage.clear();
    const syntheticGuestCycle: Cycle = {
      cycleLength: 28,
      periodLength: 5,
      startDate: "2026-01-10T00:00:00.000Z",
    };
    const privateAccountACycle: Cycle = {
      cycleLength: 31,
      periodLength: 6,
      startDate: "2026-05-19T00:00:00.000Z",
    };

    const siblingShell = document.createElement("nimi-shell");
    Object.defineProperty(siblingShell, "scope", {
      value: null,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(siblingShell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: { status: "signed-out" },
        runtime: { status: "disconnected" },
        busy: "none",
        issue: null,
        revoked: false,
        view: null,
      },
      writable: true,
      configurable: true,
    });
    document.body.prepend(siblingShell);

    // 1. Fresh guest session: zero prefilled personal data
    const firstRender = render(<App />);
    await vi.waitFor(() => {
      expect(nimiPeriSync.getSnapshot().connected).toBe(false);
    });
    expect(await storage.getUnsafe.cycles()).toBeNull();
    firstRender.unmount();

    // 2. Guest logs synthetic sample cycle -> persists across guest reopen
    await storage.set.cycles([syntheticGuestCycle]);
    const guestReopen = render(<App />);
    await vi.waitFor(async () => {
      expect(await storage.getUnsafe.cycles()).toEqual([syntheticGuestCycle]);
    });

    // 3. Connect Account A with private Nimi PC backup -> ZERO auto-upload
    const remoteDocsA = new Map<string, unknown>([
      [
        PERI_BACKUP_JSON_PATH,
        {
          format: "peri.nimi-backup/v1",
          schemaVersion: 1,
          revision: 4,
          updatedAt: "2026-05-20T09:00:00.000Z",
          clientId: "account-a-pc",
          summary: { cycleCount: 1, maxNumberOfDisplayedCycles: 6 },
          data: {
            cycles: [privateAccountACycle],
            maxNumberOfDisplayedCycles: 6,
            theme: "basic",
            language: "en",
          },
        } satisfies PeriBackupPayload,
      ],
    ]);
    const writeJsonSpyA = vi.fn((p: string, val: unknown) => {
      remoteDocsA.set(p, structuredClone(val));
      return Promise.resolve();
    });
    const scopeA = {
      viewKey: "connection-a-1",
      signal: new AbortController().signal,
      client: {
        storage: {
          readJson: vi.fn((p: string) => {
            if (!remoteDocsA.has(p)) {
              return Promise.reject(
                Object.assign(new Error("not-found"), { code: "not-found" }),
              );
            }
            return Promise.resolve({ value: remoteDocsA.get(p) });
          }),
          writeJson: writeJsonSpyA,
          assets: { read: vi.fn(), write: vi.fn() },
        },
      },
    } as unknown as NimiAppScope;

    Object.defineProperty(siblingShell, "scope", {
      value: scopeA,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(siblingShell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: "signed-in",
          user: { displayName: "Alice", accountId: "user-A" },
          viewKey: "identity-a",
          signal: new AbortController().signal,
        },
        runtime: { status: "connected", scope: scopeA },
        busy: "none",
        issue: null,
        revoked: false,
        view: { viewKey: "web-A-1", scope: scopeA },
      },
      writable: true,
      configurable: true,
    });

    act(() => {
      siblingShell.dispatchEvent(
        new CustomEvent("nimi:scope-change", {
          detail: {
            scope: scopeA,
            viewKey: "web-A-1",
            retained: false,
            reason: "connected",
          },
        }),
      );
    });

    expect(writeJsonSpyA).not.toHaveBeenCalled();
    expect(nimiPeriSync.getActiveAccountKey()).toBe("account:user-A");

    // 4. Account A explicitly restores private records from Nimi PC -> isolated from Guest storage!
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope: scopeA }),
    );
    await act(async () => {
      expect(await nimiPeriSync.restoreFromNimiPc()).toBe("restored");
    });

    expect(await storage.account.getCycles("account:user-A")).toEqual([
      privateAccountACycle,
    ]);
    // Guest storage MUST NOT contain Account A's private record!
    expect(await storage.getUnsafe.cycles()).toEqual([syntheticGuestCycle]);

    // 5. Explicit sign-out immediately clears Account A's personal record from UI & localStorage
    act(() => {
      siblingShell.dispatchEvent(
        new CustomEvent("nimi:scope-change", {
          detail: {
            scope: null,
            viewKey: null,
            retained: false,
            reason: "signed-out",
          },
        }),
      );
    });

    await vi.waitFor(async () => {
      expect(await storage.account.getCycles("account:user-A")).toBeNull();
    });
    expect(nimiPeriSync.getActiveAccountKey()).toBeNull();
    expect(await storage.getUnsafe.cycles()).toEqual([syntheticGuestCycle]);
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i)!;
      expect(k).not.toContain(ACCOUNT_CYCLES_KEY_PREFIX);
      expect(window.localStorage.getItem(k) ?? "").not.toContain("2026-05-19");
    }

    // 6. Reconnect Account A, restore private record, then switch directly to Account B
    act(() => {
      siblingShell.dispatchEvent(
        new CustomEvent("nimi:scope-change", {
          detail: {
            scope: scopeA,
            viewKey: "web-A-1",
            retained: false,
            reason: "connected",
          },
        }),
      );
    });
    await act(async () => {
      expect(await nimiPeriSync.restoreFromNimiPc()).toBe("restored");
    });

    const scopeB = {
      viewKey: "connection-b-1",
      signal: new AbortController().signal,
      client: {
        storage: {
          readJson: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error("not-found"), { code: "not-found" }),
            ),
          writeJson: vi.fn(),
          assets: { read: vi.fn(), write: vi.fn() },
        },
      },
    } as unknown as NimiAppScope;
    Object.defineProperty(siblingShell, "scope", {
      value: scopeB,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(siblingShell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: "signed-in",
          user: { displayName: "Bea", accountId: "user-B" },
          viewKey: "identity-b",
          signal: new AbortController().signal,
        },
        runtime: { status: "connected", scope: scopeB },
        busy: "none",
        issue: null,
        revoked: false,
        view: { viewKey: "web-B-1", scope: scopeB },
      },
      writable: true,
      configurable: true,
    });

    act(() => {
      siblingShell.dispatchEvent(
        new CustomEvent("nimi:scope-change", {
          detail: {
            scope: scopeB,
            viewKey: "web-B-1",
            retained: false,
            reason: "connected",
          },
        }),
      );
    });

    await vi.waitFor(async () => {
      expect(await storage.account.getCycles("account:user-A")).toBeNull();
    });
    expect(nimiPeriSync.getActiveAccountKey()).toBe("account:user-B");
    expect(nimiPeriSync.getSnapshot().lastConfirmedAt).toBeNull();
    expect(nimiPeriSync.getSnapshot().remoteSummary).toBeNull();
    // Verify Account B backing up does NOT capture Account A's private record!
    setRequireRuntimeOverride(
      vi.fn().mockResolvedValue({ ok: true, scope: scopeB }),
    );
    await act(async () => {
      expect(await nimiPeriSync.backupToNimiPc()).toBe("backed-up");
    });
    expect(nimiPeriSync.getSnapshot().remoteSummary?.cycleCount).toBe(0);

    guestReopen.unmount();
  });

  it("keeps unidentified Desktop restores in memory across reconnects without reopening a previous connection-1", async () => {
    window.localStorage.clear();
    const [guest, privateA, legacy] = createSampleCycles();
    const legacyKey = `${ACCOUNT_CYCLES_KEY_PREFIX}connection-1`;
    await Preferences.set({ key: legacyKey, value: JSON.stringify([legacy]) });
    await storage.set.cycles([guest]);
    await storage.account.setCycles("account:other", [legacy]);

    const shell = document.createElement("nimi-shell");
    document.body.prepend(shell);
    const connect = (signal: AbortSignal, viewKey: string) => {
      const backup: PeriBackupPayload = {
        format: "peri.nimi-backup/v1",
        schemaVersion: 1,
        revision: 1,
        updatedAt: "2026-12-20T00:00:00Z",
        clientId: "desktop",
        summary: { cycleCount: 1, maxNumberOfDisplayedCycles: 6 },
        data: { cycles: [privateA], maxNumberOfDisplayedCycles: 6 },
      };
      const writeJson =
        vi.fn<(path: string, payload: PeriBackupPayload) => void>();
      const scope = {
        viewKey,
        signal: new AbortController().signal,
        client: {
          storage: {
            readJson: () => Promise.resolve({ value: backup }),
            writeJson,
          },
        },
      } as unknown as NimiAppScope;
      Object.defineProperties(shell, {
        scope: { value: scope, configurable: true },
        snapshot: {
          configurable: true,
          value: {
            identity: {
              status: "signed-in",
              user: { displayName: "Same name" },
              viewKey: "identity-1",
              signal,
            },
            runtime: { status: "connected", scope },
            view: { viewKey, scope },
            revoked: false,
          },
        },
      });
      setRequireRuntimeOverride(() => Promise.resolve({ ok: true, scope }));
      return { scope, writeJson };
    };

    const identity = new AbortController().signal;
    connect(identity, "connection-1");
    const first = render(<App />);
    await act(async () => {
      expect(await nimiPeriSync.restoreFromNimiPc()).toBe("restored");
    });
    expect((await Preferences.get({ key: legacyKey })).value).toBe(
      JSON.stringify([legacy]),
    );
    expect(await storage.getUnsafe.cycles()).toEqual([guest]);
    act(() => nimiPeriSync.handleScopeLost("transient-disconnect"));
    const retained = connect(identity, "connection-2");
    act(() =>
      nimiPeriSync.handleScopeConnected(retained.scope, "connection-2"),
    );
    await act(async () => {
      expect(await nimiPeriSync.backupToNimiPc()).toBe("backed-up");
    });
    expect(retained.writeJson.mock.calls[0][1].data.cycles).toEqual([privateA]);
    first.unmount();
    nimiPeriSync.stop();

    const next = connect(new AbortController().signal, "connection-1");
    render(<App />);
    await act(() => Promise.resolve());
    await act(async () => {
      expect(await nimiPeriSync.backupToNimiPc()).toBe("backed-up");
    });
    expect(next.writeJson.mock.calls[0][1].data.cycles).toEqual([guest]);
    act(() =>
      nimiPeriSync.handleScopeLost("sign-out-or-revoked", "signed-out"),
    );
    expect((await Preferences.get({ key: legacyKey })).value).toBe(
      JSON.stringify([legacy]),
    );
    expect(await storage.account.getCycles("account:other")).toEqual([legacy]);
    expect(await storage.getUnsafe.cycles()).toEqual([guest]);
  });

  it("never leaks personal records into guest view across revoked/revocation reasonCode or manual-disconnect followed by nimi:state-change-only signed-out", async () => {
    window.localStorage.clear();
    const guestSyntheticCycle: Cycle = {
      cycleLength: 28,
      periodLength: 5,
      startDate: "2026-01-12T00:00:00.000Z",
    };
    const secretPersonalCycle: Cycle = {
      cycleLength: 33,
      periodLength: 7,
      startDate: "2026-06-21T00:00:00.000Z",
    };
    await storage.set.cycles([guestSyntheticCycle]);

    const remoteDocs = new Map<string, unknown>([
      [
        PERI_BACKUP_JSON_PATH,
        {
          format: "peri.nimi-backup/v1",
          schemaVersion: 1,
          revision: 2,
          updatedAt: "2026-06-22T08:00:00.000Z",
          clientId: "private-pc",
          summary: { cycleCount: 1, maxNumberOfDisplayedCycles: 6 },
          data: {
            cycles: [secretPersonalCycle],
            maxNumberOfDisplayedCycles: 6,
            theme: "basic",
            language: "en",
          },
        } satisfies PeriBackupPayload,
      ],
    ]);
    const scope = {
      viewKey: "connection-1",
      signal: new AbortController().signal,
      client: {
        storage: {
          readJson: vi.fn((p: string) =>
            Promise.resolve({ value: remoteDocs.get(p) }),
          ),
          writeJson: vi.fn(),
          assets: { read: vi.fn(), write: vi.fn() },
        },
      },
    } as unknown as NimiAppScope;

    const siblingShell = document.createElement("nimi-shell");
    Object.defineProperty(siblingShell, "scope", {
      value: scope,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(siblingShell, "snapshot", {
      value: {
        webView: null,
        pendingRevocation: false,
        identity: {
          status: "signed-in",
          user: { displayName: "Clara", accountId: "user-C" },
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
    document.body.prepend(siblingShell);

    setRequireRuntimeOverride(vi.fn().mockResolvedValue({ ok: true, scope }));

    const rendered = render(<App />);
    await vi.waitFor(() => {
      expect(nimiPeriSync.getActiveAccountKey()).toBe("account:user-C");
    });

    await act(async () => {
      expect(await nimiPeriSync.restoreFromNimiPc()).toBe("restored");
    });
    expect(await storage.account.getCycles("account:user-C")).toEqual([
      secretPersonalCycle,
    ]);

    // Revocation via nimi:state-change (revoked: true + RUNTIME_CLIENT_SOURCE_PAUSED)
    act(() => {
      siblingShell.dispatchEvent(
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
                message: "Paused",
                reasonCode: "RUNTIME_CLIENT_SOURCE_PAUSED",
              },
              revoked: true,
              view: null,
            },
          },
        }),
      );
    });

    await vi.waitFor(async () => {
      expect(await storage.account.getCycles("account:user-C")).toBeNull();
    });
    expect(nimiPeriSync.getSnapshot().revoked).toBe(true);
    expect(nimiPeriSync.getActiveAccountKey()).toBeNull();
    expect(await storage.getUnsafe.cycles()).toEqual([guestSyntheticCycle]);

    // Subsequent nimi:state-change-only explicit signed-out clears revocation latch & keeps guest untouched
    act(() => {
      siblingShell.dispatchEvent(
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
    });

    expect(nimiPeriSync.getSnapshot().revoked).toBe(false);
    expect(nimiPeriSync.getSnapshot().accountLabel).toBeNull();
    expect(await storage.getUnsafe.cycles()).toEqual([guestSyntheticCycle]);
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i)!;
      expect(key).not.toContain(ACCOUNT_CYCLES_KEY_PREFIX);
      expect(window.localStorage.getItem(key) ?? "").not.toContain(
        "2026-06-21",
      );
    }

    rendered.unmount();
  });
});
