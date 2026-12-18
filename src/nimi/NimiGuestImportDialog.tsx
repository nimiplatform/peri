import { useContext, useState } from "react";
import { ThemeContext } from "../state/Context";
import { isZhLocale } from "./env";
import { nimiPeriSync } from "./storage-sync";
import { useNimiSync } from "./useNimiSync";
import "./NimiBackup.css";

export function NimiGuestImportDialog() {
  const sync = useNimiSync();
  const { theme } = useContext(ThemeContext);
  const [busy, setBusy] = useState(false);
  const decision = sync.pendingGuestDecision;
  const zh = isZhLocale();

  if (!decision) return null;

  const hasRemote = decision.remoteBackup !== null;
  const remoteCount = decision.remoteBackup?.summary.cycleCount ?? 0;

  const handleImport = async () => {
    setBusy(true);
    try {
      await nimiPeriSync.importGuestIntoNimiAccount();
    } finally {
      setBusy(false);
    }
  };

  const handleLoadRemote = async () => {
    setBusy(true);
    try {
      await nimiPeriSync.loadRemoteBackupAndStashGuest();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="nimi-guest-backdrop"
      data-component="nimi-guest-import-dialog"
    >
      <div
        className={`nimi-guest-dialog ${theme}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="nimi-guest-import-title"
      >
        <h2
          id="nimi-guest-import-title"
          className="nimi-guest-title"
        >
          {zh ? "发现本地访客经期记录" : "Local Guest Cycle History Detected"}
        </h2>
        <p className="nimi-guest-body">
          {zh
            ? "为严格保护你的个人健康隐私边界，Peri 绝不会静默合并访客数据与 Nimi PC 账号数据。请选择如何处理："
            : "To keep guest and Nimi account health records strictly isolated, Peri never merges guest cycle history silently. Choose how to proceed:"}
        </p>

        <div className="nimi-guest-summary">
          <span>
            {zh
              ? `• 本地访客记录：${decision.guestCycleCount} 条周期`
              : `• Local guest history: ${decision.guestCycleCount} cycle(s)`}
          </span>
          <span>
            {hasRemote
              ? zh
                ? `• Nimi PC 账号备份：${remoteCount} 条周期`
                : `• Nimi PC account backup: ${remoteCount} cycle(s)`
              : zh
                ? "• Nimi PC 账号备份：暂无备份"
                : "• Nimi PC account backup: No backup yet"}
          </span>
        </div>

        <div className="nimi-guest-actions">
          <button
            type="button"
            className="nimi-guest-btn nimi-guest-btn--primary"
            disabled={busy}
            onClick={() => {
              void handleImport();
            }}
            data-testid="nimi-guest-import-confirm"
          >
            {busy
              ? zh
                ? "正在导入并备份…"
                : "Importing & Backing Up…"
              : hasRemote
                ? zh
                  ? "合并导入访客记录并备份到 Nimi PC"
                  : "Import & Merge Guest Cycles to Nimi PC"
                : zh
                  ? "导入访客记录并备份到 Nimi PC"
                  : "Import Guest Cycles to Nimi PC"}
          </button>

          <button
            type="button"
            className="nimi-guest-btn nimi-guest-btn--secondary"
            disabled={busy}
            onClick={() => {
              void handleLoadRemote();
            }}
            data-testid="nimi-guest-load-remote"
          >
            {hasRemote
              ? zh
                ? "载入 Nimi PC 备份（隔离暂存本地访客记录）"
                : "Load Nimi PC Backup (Keep Guest History Isolated)"
              : zh
                ? "使用空白 Nimi 账号工作区（隔离暂存访客记录）"
                : "Start Fresh Nimi Workspace (Keep Guest Isolated)"}
          </button>

          <button
            type="button"
            className="nimi-guest-btn nimi-guest-btn--ghost"
            disabled={busy}
            onClick={() => nimiPeriSync.keepGuestLocalWithoutSync()}
            data-testid="nimi-guest-keep-local"
          >
            {zh
              ? "暂不同步，继续本地访客模式"
              : "Not now — stay in local guest mode"}
          </button>
        </div>
      </div>
    </div>
  );
}
