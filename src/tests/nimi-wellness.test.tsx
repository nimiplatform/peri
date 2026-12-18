import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { NimiAppScope } from "@nimiplatform/app-shell";
import type { NimiLocalAppTextTurnEvent } from "@nimiplatform/sdk/app";
import App from "../App";
import TabWellness from "../pages/TabWellness";
import { CyclesContext, SettingsContext, ThemeContext } from "../state/Context";
import type { Cycle } from "../data/ICycle";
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
import { nimiPeriSync } from "../nimi/storage-sync";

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
      { cycleLength: 0, periodLength: 5, startDate: "2026-04-02T00:00:00.000Z" },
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

    // Non-medical disclaimer, local_only privacy indicator, and model pill are visible; no Guest Preview banner.
    expect(getByTestId("wellness-non-medical-notice")).toBeTruthy();
    expect(getByTestId("wellness-local-only-badge")).toBeTruthy();
    expect(
      document.querySelector(`nimi-model-pill[slot-id="${WELLNESS_SLOT_ID}"]`),
    ).not.toBeNull();
    expect(container.textContent ?? "").not.toMatch(/Guest Preview/i);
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
      expect(queryByTestId("wellness-output-card")?.textContent ?? "").toContain(
        "Cycle summary:",
      );
    });

    expect(streamTurnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { slotId: WELLNESS_SLOT_ID },
      }),
    );

    // Finish streaming cleanly
    releaseSecondChunk();
    await vi.waitFor(() => {
      expect(queryByTestId("wellness-output-card")?.textContent ?? "").toContain(
        "regular 27-29 day pattern.",
      );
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

  it("surfaces actionable error when AI stream emits failed event", async () => {
    const { scope } = createMockScope(() => ({
      cancel: vi.fn().mockResolvedValue(undefined),
      async *[Symbol.asyncIterator]() {
        yield {
          type: "failed",
          reasonCode: "ROUTE_POLICY_CONSTRAINT_LOCAL_ONLY",
          actionHint: "Select an on-device model in Nimi Center.",
        } as unknown as NimiLocalAppTextTurnEvent;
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
});
