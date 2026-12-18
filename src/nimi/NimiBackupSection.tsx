import { useContext, useState } from "react";
import { IonItem, IonLabel } from "@ionic/react";
import { ThemeContext } from "../state/Context";
import { isZhLocale } from "./env";
import { nimiPeriSync, PERI_BACKUP_JSON_PATH } from "./storage-sync";
import { useNimiSync } from "./useNimiSync";
import "./NimiBackup.css";

interface NimiBackupSectionProps {
  variant: "menu" | "card";
}

function formatSyncStatus(
  syncState: ReturnType<typeof useNimiSync>["syncState"],
  lastConfirmedAt: string | null,
  cycleCount: number | null,
  zh: boolean,
): { text: string; tone: "normal" | "warning" | "error" } {
  switch (syncState) {
    case "confirmed": {
      const timeLabel = lastConfirmedAt
        ? new Date(lastConfirmedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "";
      const countPart =
        cycleCount !== null
          ? zh
            ? ` · ${cycleCount} 条周期`
            : ` · ${cycleCount} cycle(s)`
          : "";
      return {
        text: zh
          ? `已备份至 Nimi PC${timeLabel ? `（${timeLabel}）` : ""}${countPart}`
          : `Backed up to Nimi PC${timeLabel ? ` (${timeLabel})` : ""}${countPart}`,
        tone: "normal",
      };
    }
    case "syncing":
      return {
        text: zh ? "正在备份至 Nimi PC…" : "Backing up to Nimi PC…",
        tone: "normal",
      };
    case "hydrating":
      return {
        text: zh ? "正在读取 Nimi PC 备份…" : "Checking Nimi PC backup…",
        tone: "normal",
      };
    case "dirty":
      return {
        text: zh
          ? "本地有尚未备份到 Nimi PC 的更新"
          : "Local changes are not yet backed up to Nimi PC",
        tone: "warning",
      };
    case "disconnected-unsynced":
      return {
        text: zh
          ? "已断开 Nimi PC — 改动仅保存在本地，尚未备份"
          : "Disconnected — changes are local only and not saved to Nimi PC",
        tone: "warning",
      };
    case "needs-guest-decision":
      return {
        text: zh
          ? "等待确认是否导入本地访客周期记录"
          : "Waiting for guest cycle import choice",
        tone: "warning",
      };
    case "error":
      return {
        text: zh
          ? "Nimi PC 备份出错，请重试"
          : "Nimi PC backup error — please retry",
        tone: "error",
      };
    case "guest-local":
    default:
      return {
        text: zh
          ? "本地访客模式（仅保存在当前浏览器，未同步至 Nimi PC）"
          : "Guest Preview (local browser only — not backed up to Nimi PC)",
        tone: "normal",
      };
  }
}

export function NimiBackupSection({ variant }: NimiBackupSectionProps) {
  const sync = useNimiSync();
  const { theme } = useContext(ThemeContext);
  const [busyAction, setBusyAction] = useState<"backup" | "restore" | null>(
    null,
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const zh = isZhLocale();

  if (!sync.nimiMode) return null;

  const status = formatSyncStatus(
    sync.syncState,
    sync.lastConfirmedAt,
    sync.remoteSummary?.cycleCount ?? null,
    zh,
  );

  const busy =
    busyAction !== null ||
    sync.syncState === "syncing" ||
    sync.syncState === "hydrating";

  const handleBackup = async () => {
    setBusyAction("backup");
    setFeedback(null);
    try {
      const ok = await nimiPeriSync.backupToNimiPc();
      if (ok) {
        setFeedback(
          zh
            ? "已将私密周期记录备份至 Nimi PC。"
            : "Cycle history backed up to your Nimi PC.",
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestore = async () => {
    setBusyAction("restore");
    setFeedback(null);
    try {
      const result = await nimiPeriSync.restoreFromNimiPc();
      if (result === "restored") {
        setFeedback(
          zh
            ? "已从 Nimi PC 恢复私密周期记录。"
            : "Cycle history restored from your Nimi PC backup.",
        );
      } else if (result === "empty") {
        setFeedback(
          zh
            ? "Nimi PC 上尚无 Peri 备份记录。"
            : "No Peri backup found on your Nimi PC yet.",
        );
      }
    } finally {
      setBusyAction(null);
    }
  };

  const statusClass = [
    "nimi-backup-status",
    status.tone === "warning" ? "nimi-backup-status--warning" : "",
    status.tone === "error" ? "nimi-backup-status--error" : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (variant === "menu") {
    return (
      <div
        className={theme}
        data-component="nimi-backup-menu"
      >
        <IonItem lines="full">
          <IonLabel color={`dark-${theme}`}>
            {zh ? "Nimi PC 私密健康备份" : "Nimi PC Private Backup"}
          </IonLabel>
        </IonItem>
        <div className="nimi-backup-menu-section">
          <p
            className={statusClass}
            data-testid="nimi-backup-status-menu"
          >
            {status.text}
            {sync.lastError ? ` (${sync.lastError})` : ""}
          </p>
          <div className="nimi-backup-actions">
            <button
              type="button"
              className="nimi-backup-btn nimi-backup-btn--primary"
              disabled={busy}
              onClick={() => {
                void handleBackup();
              }}
              data-testid="nimi-backup-save-menu"
            >
              {busyAction === "backup"
                ? zh
                  ? "备份中…"
                  : "Backing up…"
                : zh
                  ? "备份到 Nimi PC"
                  : "Back up"}
            </button>
            <button
              type="button"
              className="nimi-backup-btn"
              disabled={busy}
              onClick={() => {
                void handleRestore();
              }}
              data-testid="nimi-backup-restore-menu"
            >
              {busyAction === "restore"
                ? zh
                  ? "恢复中…"
                  : "Restoring…"
                : zh
                  ? "从 Nimi PC 恢复"
                  : "Restore"}
            </button>
          </div>
          {feedback && (
            <p
              className="nimi-backup-feedback"
              role="status"
            >
              {feedback}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <section
      className={`nimi-backup-card ${theme}`}
      aria-label={zh ? "Nimi PC 私密健康备份" : "Nimi PC Private Health Backup"}
      data-component="nimi-backup-card"
    >
      <div className="nimi-backup-card-header">
        <h3 className="nimi-backup-card-title">
          {zh ? "Nimi PC 私密健康备份与恢复" : "Nimi PC Private Health Backup"}
        </h3>
        <span className="nimi-backup-path-hint">{PERI_BACKUP_JSON_PATH}</span>
      </div>
      <p
        className={statusClass}
        data-testid="nimi-backup-status-card"
      >
        {status.text}
        {sync.lastError ? ` (${sync.lastError})` : ""}
      </p>
      <div className="nimi-backup-actions">
        <button
          type="button"
          className="nimi-backup-btn nimi-backup-btn--primary"
          disabled={busy}
          onClick={() => {
            void handleBackup();
          }}
          data-testid="nimi-backup-save-card"
        >
          {busyAction === "backup"
            ? zh
              ? "备份中…"
              : "Backing up…"
            : zh
              ? "立即备份到 Nimi PC"
              : "Back up to Nimi PC"}
        </button>
        <button
          type="button"
          className="nimi-backup-btn"
          disabled={busy}
          onClick={() => {
            void handleRestore();
          }}
          data-testid="nimi-backup-restore-card"
        >
          {busyAction === "restore"
            ? zh
              ? "恢复中…"
              : "Restoring…"
            : zh
              ? "从 Nimi PC 恢复"
              : "Restore from Nimi PC"}
        </button>
      </div>
      {feedback && (
        <p
          className="nimi-backup-feedback"
          role="status"
        >
          {feedback}
        </p>
      )}
    </section>
  );
}
