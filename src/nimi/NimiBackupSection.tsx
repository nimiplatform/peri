import { useContext, useEffect, useState } from "react";
import { IonItem, IonLabel } from "@ionic/react";
import { ThemeContext } from "../state/Context";
import { isZhLocale } from "./env";
import { nimiPeriSync } from "./storage-sync";
import { useNimiSync } from "./useNimiSync";
import "./NimiBackup.css";

interface NimiBackupSectionProps {
  variant: "menu" | "card";
}

function formatLastBackupMeta(
  lastConfirmedAt: string | null,
  cycleCount: number | null,
  zh: boolean,
): string | null {
  if (!lastConfirmedAt) return null;
  const timeLabel = new Date(lastConfirmedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const countPart =
    cycleCount !== null
      ? zh
        ? ` · ${cycleCount} 条周期`
        : ` · ${cycleCount} cycle(s)`
      : "";
  return zh
    ? `最近备份：${timeLabel}${countPart}`
    : `Last backup: ${timeLabel}${countPart}`;
}

export function NimiBackupSection({ variant }: NimiBackupSectionProps) {
  const sync = useNimiSync();
  const { theme } = useContext(ThemeContext);
  const [busyAction, setBusyAction] = useState<"backup" | "restore" | null>(
    null,
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const zh = isZhLocale();

  // Clear action feedback on sign-out, revocation, or cross-account switch.
  useEffect(() => {
    setFeedback(null);
  }, [sync.viewKey, sync.accountKey]);

  useEffect(() => {
    if (
      sync.lastConfirmedAt === null &&
      sync.viewKey === null &&
      !sync.connected
    ) {
      setFeedback(null);
    }
  }, [sync.lastConfirmedAt, sync.viewKey, sync.connected]);

  if (!sync.nimiMode) return null;

  const temporaryNotice =
    sync.accountKey !== null && typeof sync.accountKey !== "string"
      ? zh
        ? "无法确认账号，本次编辑和恢复的周期记录只在当前会话中保留。请在关闭前备份到 Nimi PC。"
        : "Peri can’t identify your account. Edits and restored cycles last only for this session. Back up to Nimi PC before closing."
      : null;

  const lastBackupMeta = formatLastBackupMeta(
    sync.lastConfirmedAt,
    sync.remoteSummary?.cycleCount ?? null,
    zh,
  );

  const busy =
    busyAction !== null ||
    sync.status === "backing-up" ||
    sync.status === "restoring";

  const handleBackup = async () => {
    setBusyAction("backup");
    setFeedback(null);
    try {
      const result = await nimiPeriSync.backupToNimiPc();
      if (result === "backed-up") {
        setFeedback(
          zh
            ? "已将私密周期记录备份至 Nimi PC。"
            : "Cycle history backed up to your Nimi PC.",
        );
      }
      // On "connection-required", Nimi Center slides out contextually — stay silent.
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
      // On "connection-required", Nimi Center slides out contextually — stay silent.
    } finally {
      setBusyAction(null);
    }
  };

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
            className="nimi-backup-disclosure"
            data-testid="nimi-local-storage-disclosure-menu"
          >
            {temporaryNotice ?? (zh
              ? "本地周期记录默认仅存于本设备，仅在你主动操作时备份或恢复到 Nimi PC。"
              : "Cycle logs stay in local storage on this device and are only backed up or restored when you choose.")}
          </p>
          {lastBackupMeta && (
            <p
              className="nimi-backup-meta"
              data-testid="nimi-backup-meta-menu"
            >
              {lastBackupMeta}
            </p>
          )}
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
              data-testid="nimi-backup-feedback-menu"
            >
              {feedback}
            </p>
          )}
          {sync.lastError && (
            <p
              className="nimi-backup-error"
              role="alert"
              data-testid="nimi-backup-error-menu"
            >
              {sync.lastError}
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
      </div>
      <p
        className="nimi-backup-disclosure"
        data-testid="nimi-local-storage-disclosure-card"
      >
        {temporaryNotice ?? (zh
          ? "你的周期记录默认仅保存在当前设备本地存储中，除非你主动备份到 Nimi PC，否则不会上传。退出登录或切换账号时会立即隔离并清除私密账号记录。"
          : "Your cycle logs stay in local storage on this device and are never uploaded unless you explicitly back up to your Nimi PC. Signing out or switching accounts immediately isolates and clears private account records.")}
      </p>
      {lastBackupMeta && (
        <p
          className="nimi-backup-meta"
          data-testid="nimi-backup-meta-card"
        >
          {lastBackupMeta}
        </p>
      )}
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
          data-testid="nimi-backup-feedback-card"
        >
          {feedback}
        </p>
      )}
      {sync.lastError && (
        <p
          className="nimi-backup-error"
          role="alert"
          data-testid="nimi-backup-error-card"
        >
          {sync.lastError}
        </p>
      )}
    </section>
  );
}
