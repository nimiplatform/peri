import type {
  NimiLocalAppTextMessage,
  NimiLocalAppTextTurnEvent,
  NimiLocalAppTextTurnInput,
} from "@nimiplatform/sdk/app";
import type { NimiRequireRuntimeReason } from "@nimiplatform/app-shell";
import type { Cycle } from "../data/ICycle";
import {
  getAverageLengthOfCycle,
  getAverageLengthOfPeriod,
  getDayOfCycle,
  getLengthOfLastPeriod,
} from "../state/CalculationLogics";
import {
  guardNimiRuntime,
  isBlockedNimiResult,
  isZhLocale,
  WELLNESS_SLOT_ID,
} from "./env";

// ── Active stream cancellation & sensitive output purge registry ────────────

const activeStreams = new Map<string, () => void>();
const purgeListeners = new Set<() => void>();
let streamCounter = 0;

export function abortAllNimiWellnessStreams(): void {
  const cancellers = [...activeStreams.values()];
  activeStreams.clear();
  for (const cancel of cancellers) {
    try {
      cancel();
    } catch {
      // Best-effort cancellation during teardown/revocation.
    }
  }
}

export function getActiveNimiWellnessStreamCount(): number {
  return activeStreams.size;
}

export function onWellnessPurge(listener: () => void): () => void {
  purgeListeners.add(listener);
  return () => {
    purgeListeners.delete(listener);
  };
}

export function emitWellnessPurge(): void {
  abortAllNimiWellnessStreams();
  for (const listener of purgeListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber error during purge.
    }
  }
}

// ── Anonymized cycle metrics (strictly date-free by design) ─────────────────

export type WellnessPhaseKey =
  | "none"
  | "menstrual"
  | "follicular"
  | "ovulation"
  | "luteal";

export type WellnessReflectionMode =
  | "trend-summary"
  | "phase-self-care"
  | "doctor-visit-prep";

export interface WellnessDataScopeOptions {
  /** Include anonymized numeric averages, range, and estimated phase (no dates). */
  readonly includeAveragesAndPhase: boolean;
  /** Include relative past cycle/period durations (e.g. Cycle -1: 28d / 5d, still no dates). */
  readonly includeRelativeDurations: boolean;
}

export interface RelativeCycleDuration {
  readonly indexAgo: number;
  readonly cycleDays: number;
  readonly periodDays: number;
}

export interface AnonymizedCycleSummary {
  readonly trackedCyclesCount: number;
  readonly completedCyclesCount: number;
  readonly averageCycleLength: number | null;
  readonly minCycleLength: number | null;
  readonly maxCycleLength: number | null;
  readonly cycleVariabilityDays: number | null;
  readonly averagePeriodLength: number | null;
  readonly currentCycleDay: number | null;
  readonly currentPhaseKey: WellnessPhaseKey;
  readonly relativeDurations: readonly RelativeCycleDuration[];
}

export type NimiWellnessStreamResult =
  | { readonly status: "completed"; readonly text: string }
  | {
      readonly status: "connection-required";
      readonly reason: NimiRequireRuntimeReason;
      readonly prompted: boolean;
    }
  | { readonly status: "cancelled"; readonly partialText: string }
  | {
      readonly status: "error";
      readonly message: string;
      readonly partialText: string;
    };

export function resolvePhaseKey(
  cycles: readonly Cycle[],
  maxDisplayedCycles: number,
): WellnessPhaseKey {
  if (cycles.length === 0) return "none";
  const mutableCycles = [...cycles];
  const lengthOfCycle = getAverageLengthOfCycle(
    mutableCycles,
    maxDisplayedCycles,
  );
  const lengthOfPeriod = getLengthOfLastPeriod(mutableCycles);
  const currentDay = getDayOfCycle(mutableCycles);

  if (currentDay <= lengthOfPeriod) {
    return "menstrual";
  }

  const lutealPhaseLength = 14;
  const ovulationOnError = 2;
  const ovulationDay = lengthOfCycle - lutealPhaseLength;

  if (currentDay <= ovulationDay - ovulationOnError) {
    return "follicular";
  }
  if (currentDay <= ovulationDay + ovulationOnError) {
    return "ovulation";
  }
  return "luteal";
}

export function getLocalizedPhaseLabel(
  phaseKey: WellnessPhaseKey,
  zh: boolean,
): string {
  switch (phaseKey) {
    case "menstrual":
      return zh ? "月经期" : "Menstrual phase";
    case "follicular":
      return zh ? "卵泡期" : "Follicular phase";
    case "ovulation":
      return zh ? "排卵期（估算）" : "Estimated ovulation window";
    case "luteal":
      return zh ? "黄体期" : "Luteal phase";
    case "none":
    default:
      return zh ? "尚未记录周期" : "No cycle logged yet";
  }
}

/**
 * Builds a strictly anonymized, calendar-date-free numeric summary from local Peri cycles.
 * Never includes `startDate` or any calendar dates.
 */
export function buildAnonymizedCycleSummary(
  cycles: readonly Cycle[],
  maxDisplayedCycles: number,
): AnonymizedCycleSummary {
  const limited = cycles.slice(0, Math.max(1, maxDisplayedCycles));
  if (limited.length === 0) {
    return {
      trackedCyclesCount: 0,
      completedCyclesCount: 0,
      averageCycleLength: null,
      minCycleLength: null,
      maxCycleLength: null,
      cycleVariabilityDays: null,
      averagePeriodLength: null,
      currentCycleDay: null,
      currentPhaseKey: "none",
      relativeDurations: [],
    };
  }

  const completed = limited.filter((c) => c.cycleLength > 0);
  const completedLengths = completed.map((c) => c.cycleLength);
  const mutableLimited = [...limited];

  const avgCycle =
    limited.length > 1
      ? getAverageLengthOfCycle(mutableLimited, maxDisplayedCycles)
      : completedLengths.length === 1
        ? completedLengths[0]
        : null;
  const avgPeriod = getAverageLengthOfPeriod(mutableLimited, maxDisplayedCycles);

  const minCycle =
    completedLengths.length > 0 ? Math.min(...completedLengths) : null;
  const maxCycle =
    completedLengths.length > 0 ? Math.max(...completedLengths) : null;
  const variability =
    completedLengths.length >= 2 && minCycle !== null && maxCycle !== null
      ? maxCycle - minCycle
      : null;

  const currentDay = getDayOfCycle(mutableLimited);
  const currentPhaseKey = resolvePhaseKey(mutableLimited, maxDisplayedCycles);

  // Relative durations only (index ago, cycle days, period days) — zero dates!
  const relativeDurations: RelativeCycleDuration[] = completed
    .slice(0, 12)
    .map((cycle, idx) => ({
      indexAgo: idx + 1,
      cycleDays: cycle.cycleLength,
      periodDays: cycle.periodLength,
    }));

  return {
    trackedCyclesCount: limited.length,
    completedCyclesCount: completed.length,
    averageCycleLength: avgCycle && avgCycle > 0 ? avgCycle : null,
    minCycleLength: minCycle,
    maxCycleLength: maxCycle,
    cycleVariabilityDays: variability,
    averagePeriodLength: avgPeriod > 0 ? avgPeriod : null,
    currentCycleDay: currentDay > 0 ? currentDay : null,
    currentPhaseKey,
    relativeDurations,
  };
}

/**
 * Formats the exact anonymized context text passed to the selected model
 * (and shown verbatim in the UI privacy preview).
 */
export function formatAnonymizedWellnessInput(
  summary: AnonymizedCycleSummary,
  scope: WellnessDataScopeOptions,
  personalNote: string,
  zh: boolean,
): string {
  const lines: string[] = [];

  if (scope.includeAveragesAndPhase) {
    if (summary.trackedCyclesCount === 0) {
      lines.push(
        zh
          ? "- 已记录周期：0 条（尚未标记经期，请提供一般性、非诊断性的健康反思与参考建议）"
          : "- Tracked cycles: 0 (no cycles logged yet; provide general non-diagnostic wellness reflection)",
      );
    } else {
      lines.push(
        zh
          ? `- 已记录周期数：${summary.trackedCyclesCount}（已完成周期：${summary.completedCyclesCount}）`
          : `- Tracked cycles: ${summary.trackedCyclesCount} (completed cycles: ${summary.completedCyclesCount})`,
      );
      if (summary.averageCycleLength !== null) {
        lines.push(
          zh
            ? `- 平均周期长度：${summary.averageCycleLength} 天`
            : `- Average cycle length: ${summary.averageCycleLength} days`,
        );
      }
      if (
        summary.minCycleLength !== null &&
        summary.maxCycleLength !== null &&
        summary.cycleVariabilityDays !== null
      ) {
        lines.push(
          zh
            ? `- 周期波动范围：${summary.minCycleLength}–${summary.maxCycleLength} 天（极差 ${summary.cycleVariabilityDays} 天）`
            : `- Cycle length range: ${summary.minCycleLength}-${summary.maxCycleLength} days (spread: ${summary.cycleVariabilityDays} days)`,
        );
      }
      if (summary.averagePeriodLength !== null) {
        lines.push(
          zh
            ? `- 平均经期持续天数：${summary.averagePeriodLength} 天`
            : `- Average period duration: ${summary.averagePeriodLength} days`,
        );
      }
      if (summary.currentCycleDay !== null) {
        lines.push(
          zh
            ? `- 当前处于第 ${summary.currentCycleDay} 天，估算阶段：${getLocalizedPhaseLabel(summary.currentPhaseKey, true)}`
            : `- Current cycle day: Day ${summary.currentCycleDay}, estimated phase: ${getLocalizedPhaseLabel(summary.currentPhaseKey, false)}`,
        );
      }
    }
  } else {
    lines.push(
      zh
        ? "- 周期统计数据：用户未选择共享任何本地周期统计"
        : "- Local cycle metrics: Not shared by user choice",
    );
  }

  if (scope.includeRelativeDurations && summary.relativeDurations.length > 0) {
    const seq = summary.relativeDurations
      .map((item) =>
        zh
          ? `前第${item.indexAgo}周期: 周期${item.cycleDays}天 / 经期${item.periodDays}天`
          : `Cycle -${item.indexAgo}: ${item.cycleDays}d cycle / ${item.periodDays}d period`,
      )
      .join(zh ? "；" : "; ");
    lines.push(
      zh
        ? `- 近期相对周期时长（无日历日期）：${seq}`
        : `- Recent relative durations (no calendar dates): ${seq}`,
    );
  }

  const trimmedNote = personalNote.trim();
  if (trimmedNote) {
    lines.push(
      zh
        ? `- 用户补充关注点：${trimmedNote}`
        : `- User reflection note: ${trimmedNote}`,
    );
  }

  return lines.join("\n");
}

function buildSystemPrompt(mode: WellnessReflectionMode, zh: boolean): string {
  const safetyGuard = zh
    ? [
        "你是 Peri 的健康反思助手。",
        "严格安全边界：",
        "- 你不是医生，绝对不能提供医疗诊断、疾病判断、处方用药建议或临床避孕/备孕指导。",
        "- 语气保持温和、清晰、尊重隐私、不过度焦虑。",
        "- 如果用户提到严重疼痛、大量或异常出血、持续停经/剧烈周期变化或妊娠疑问，温和建议咨询妇科或全科医生。",
        "- 仅依据提供的匿名周期指标回答，不要臆造未提供的症状或日期。",
      ]
    : [
        "You are Peri's Wellness Companion.",
        "Strict safety boundaries:",
        "- You are NOT a doctor. Never diagnose conditions, prescribe medications, or give clinical contraception or fertility guarantees.",
        "- Keep tone calm, supportive, clear, and non-alarmist.",
        "- If severe pain, heavy/unusual bleeding, persistent missed/irregular cycles, or pregnancy questions are raised, gently recommend consulting a qualified healthcare professional.",
        "- Ground your response strictly in the anonymized metrics provided; never invent dates or symptoms.",
      ];

  const modePrompt =
    mode === "trend-summary"
      ? zh
        ? [
            "任务：基于匿名周期指标，输出简洁的「周期趋势摘要」（Markdown 列表形式）：",
            "1. 周期规律性与波动观察（客观概括平均时长与波动范围）。",
            "2. 值得继续记录的日常维度（如精力、睡眠、经量感受等）。",
            "3. 何时值得考虑咨询医生的温和提示。",
          ]
        : [
            "Task: Produce a concise 'Cycle Trend Summary' using clean bullet points:",
            "1. Regularity & variability observations based strictly on the provided numbers.",
            "2. Helpful non-medical details to keep noting over coming cycles (e.g., energy, rest, discomfort).",
            "3. A brief, calm reminder of signs that are worth discussing with a clinician.",
          ]
      : mode === "phase-self-care"
        ? zh
          ? [
              "任务：结合当前估算周期阶段，输出温和实用的「阶段自我关怀反思」：",
              "1. 当前阶段常见节奏特点（简要说明，不作医学定性）。",
              "2. 休息、温和运动与日常安排建议（2-4 条可执行小建议）。",
              "3. 饮水、均衡饮食与情绪照护小提示。",
            ]
          : [
              "Task: Offer a calm, practical 'Phase-Aware Self-Care Reflection':",
              "1. Brief, non-diagnostic context for the current estimated phase.",
              "2. Rest, pacing, and gentle movement ideas (2-4 practical suggestions).",
              "3. Hydration, balanced nourishment, and comfort check-in ideas.",
            ]
        : zh
          ? [
              "任务：帮助用户整理一份清晰的「就医提问准备清单」：",
              "1. 一段简洁客观的个人周期概况（便于就诊时直接口述或展示给医生）。",
              "2. 4–6 个具体、有条理的医生沟通问题。",
              "3. 就诊前可以提前回忆或携带的补充信息清单。",
            ]
          : [
              "Task: Prepare a clear, organized 'Doctor Visit Prep' note:",
              "1. A concise factual cycle summary the user can read or share during an appointment.",
              "2. 4-6 clear, focused questions to ask an OB-GYN or primary care clinician.",
              "3. A short checklist of extra context worth bringing to the visit.",
            ];

  return [...safetyGuard, "", ...modePrompt].join("\n");
}

export interface StreamWellnessReflectionOptions {
  readonly mode: WellnessReflectionMode;
  readonly summary: AnonymizedCycleSummary;
  readonly scope: WellnessDataScopeOptions;
  readonly personalNote: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (delta: string, fullText: string) => void;
}

export async function streamWellnessReflection(
  options: StreamWellnessReflectionOptions,
): Promise<NimiWellnessStreamResult> {
  const zh = isZhLocale();
  const featureName =
    options.mode === "trend-summary"
      ? zh
        ? "周期趋势摘要"
        : "Cycle Trend Summary"
      : options.mode === "phase-self-care"
        ? zh
          ? "阶段自我关怀反思"
          : "Phase Self-Care Reflection"
        : zh
          ? "就医提问准备"
          : "Doctor Visit Prep";

  const guard = await guardNimiRuntime({
    feature: featureName,
    action: "ai",
    slotId: WELLNESS_SLOT_ID,
  });

  if (!guard.ok) {
    if (isBlockedNimiResult(guard)) {
      return {
        status: "connection-required",
        reason: guard.reason,
        prompted: guard.prompted,
      };
    }
    return {
      status: "error",
      message: zh
        ? "Nimi Runtime 当前不可用，请确认 Nimi PC 已连接。"
        : "Nimi Runtime is currently unavailable.",
      partialText: "",
    };
  }

  const { scope } = guard;
  if (scope.signal.aborted || options.signal?.aborted) {
    return { status: "cancelled", partialText: "" };
  }

  const streamKey = `peri-wellness-${++streamCounter}`;
  let cancelled = false;
  let cancelUnderlying: (() => Promise<void>) | null = null;
  const triggerCancel = () => {
    cancelled = true;
    void cancelUnderlying?.().catch(() => undefined);
  };

  activeStreams.set(streamKey, triggerCancel);
  const onAbort = () => triggerCancel();
  scope.signal.addEventListener("abort", onAbort, { once: true });
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let fullText = "";
  let sawTerminal = false;

  const anonymizedInput = formatAnonymizedWellnessInput(
    options.summary,
    options.scope,
    options.personalNote,
    zh,
  );

  const messages: readonly NimiLocalAppTextMessage[] = [
    { role: "system", text: buildSystemPrompt(options.mode, zh) },
    {
      role: "user",
      text: `${zh ? "所选周期信息：" : "Selected cycle context:"}\n${anonymizedInput}`,
    },
  ];

  try {
    const { revision, effectiveSelections } = await scope.client.aiConfig.get({
      slotId: WELLNESS_SLOT_ID,
    });
    if (cancelled) return { status: "cancelled", partialText: "" };

    const selection = effectiveSelections.find(
      (item) => item.capabilityContract === "text.generate",
    );
    const resource = selection?.resource;
    const unavailable = zh
      ? "请在 Nimi Center 选择可用的文本模型。"
      : "Choose a ready text model in Nimi Center.";
    if (
      !revision ||
      selection?.state !== "ready" ||
      (resource?.oneofKind !== "local" && resource?.oneofKind !== "cloud")
    ) {
      return { status: "error", message: unavailable, partialText: "" };
    }
    if (resource.oneofKind === "cloud") {
      const { provider, label } = resource.cloud.connector;
      const { modelId } = resource.cloud.target.target;
      const destination = `${provider} (${label}) · ${modelId}`;
      const question = zh
        ? `是否将预览中的周期统计、所选时长及你填写的备注发送给云端模型？\n${destination}`
        : `Send the previewed cycle metrics, selected durations and any personal note to this cloud model?\n${destination}`;
      if (!window.confirm(question) || cancelled) {
        return { status: "cancelled", partialText: "" };
      }
    }

    const turnInput: NimiLocalAppTextTurnInput = {
      selection: { slotId: WELLNESS_SLOT_ID, expectedRevision: revision },
      ...(resource.oneofKind === "local" && { routePolicy: "local-only" }),
      messages,
      temperature: 0.35,
      maxTokens: 900,
    };
    const stream = await scope.client.ai.text.streamTurn(turnInput);
    cancelUnderlying = () => stream.cancel();

    if (cancelled || scope.signal.aborted || options.signal?.aborted) {
      await stream.cancel().catch(() => undefined);
      return { status: "cancelled", partialText: fullText };
    }

    for await (const event of stream as AsyncIterable<NimiLocalAppTextTurnEvent>) {
      if (cancelled || scope.signal.aborted || options.signal?.aborted) {
        await stream.cancel().catch(() => undefined);
        return { status: "cancelled", partialText: fullText };
      }
      if (event.type === "delta") {
        fullText += event.text;
        options.onDelta?.(event.text, fullText);
      } else if (event.type === "completed") {
        sawTerminal = true;
        break;
      } else if (event.type === "failed") {
        sawTerminal = true;
        const msg = event.actionHint
          ? `${event.reasonCode}: ${event.actionHint}`
          : `Nimi AI failed (${event.reasonCode})`;
        return { status: "error", message: msg, partialText: fullText };
      }
    }

    if (cancelled || scope.signal.aborted || options.signal?.aborted) {
      return { status: "cancelled", partialText: fullText };
    }
    if (!sawTerminal && !fullText.trim()) {
      return {
        status: "error",
        message: zh
          ? "AI 流提前结束，未返回结果。"
          : "AI stream ended before returning a response.",
        partialText: fullText,
      };
    }

    return { status: "completed", text: fullText };
  } catch (error) {
    if (cancelled || scope.signal.aborted || options.signal?.aborted) {
      return { status: "cancelled", partialText: fullText };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { status: "error", message, partialText: fullText };
  } finally {
    scope.signal.removeEventListener("abort", onAbort);
    options.signal?.removeEventListener("abort", onAbort);
    activeStreams.delete(streamKey);
  }
}
