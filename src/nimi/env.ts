import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiShellElement,
} from "@nimiplatform/app-shell";
import i18n from "i18next";

export const WELLNESS_SLOT_ID = "wellness" as const;

export { isNimiConnectionRequiredResult, NIMI_CONNECTION_REQUIRED_REASON_CODE };

export type RequireRuntimeFn = (
  options?: NimiRequireRuntimeOptions,
) => Promise<NimiRequireRuntimeResult>;

let customRequireRuntime: RequireRuntimeFn | null = null;

/** Test seam to inject a mock `requireNimiRuntime` without touching DOM globals. */
export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn;
}

export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== "undefined" &&
    Boolean(
      (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown })
        .__NIMI_APP_SHELL_BOOTSTRAP__,
    )
  ) {
    return true;
  }
  if (
    typeof document !== "undefined" &&
    document.querySelector("nimi-shell") !== null
  ) {
    return true;
  }
  return import.meta.env?.VITE_NIMI_MODE === "1";
}

export function isZhLocale(): boolean {
  const lang = (i18n.language || "en").toLowerCase();
  return lang.startsWith("zh");
}

export function getActiveNimiShell(): NimiShellElement | null {
  return getNimiShell();
}

export async function guardNimiRuntime(
  options: NimiRequireRuntimeOptions,
): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime;
  return fn(options);
}

export function isBlockedNimiResult(
  result: NimiRequireRuntimeResult,
): result is NimiRequireRuntimeBlockedResult {
  return !result.ok && isNimiConnectionRequiredResult(result);
}

export function formatConnectionRequiredMessage(
  reason: NimiRequireRuntimeReason,
  feature?: string,
  slotId?: string,
): string {
  const zh = isZhLocale();
  if (reason === "slot-unconfigured" || reason === "slot-blocked") {
    const slot = slotId ?? WELLNESS_SLOT_ID;
    return zh
      ? `「${slot}」槽位仅允许使用本机模型（local_only）。请在 Nimi Center 中选择可用的本机文本模型后再继续${feature ? `「${feature}」` : ""}。`
      : `The "${slot}" slot is on-device only (local_only). Select an available local text model in Nimi Center before running ${feature ?? "this reflection"}.`;
  }
  if (reason === "revoked") {
    return zh
      ? "Nimi PC 授权已撤销或暂停，请重新连接 Nimi PC 后继续。"
      : "Your Nimi PC authorization was revoked or paused. Reconnect your Nimi PC to continue.";
  }
  return zh
    ? `使用${feature ? `「${feature}」` : "该功能"}需要先连接你的 Nimi PC。`
    : `Connect your Nimi PC in Nimi Center to use ${feature ?? "this feature"}.`;
}
