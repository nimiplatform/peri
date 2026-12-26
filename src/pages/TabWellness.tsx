import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { IonContent, IonIcon, IonPage } from "@ionic/react";
import { shieldCheckmarkOutline } from "ionicons/icons";
import { CyclesContext, SettingsContext, ThemeContext } from "../state/Context";
import { isZhLocale, WELLNESS_SLOT_ID } from "../nimi/env";
import {
  buildAnonymizedCycleSummary,
  formatAnonymizedWellnessInput,
  onWellnessPurge,
  streamWellnessReflection,
  type WellnessReflectionMode,
} from "../nimi/wellness";
import { NimiBackupSection } from "../nimi/NimiBackupSection";
import "./TabWellness.css";

const TabWellness = () => {
  const { cycles } = useContext(CyclesContext);
  const { theme } = useContext(ThemeContext);
  const { maxNumberOfDisplayedCycles } = useContext(SettingsContext);
  const zh = isZhLocale();

  const [mode, setMode] = useState<WellnessReflectionMode>("trend-summary");
  const [includeAveragesAndPhase, setIncludeAveragesAndPhase] = useState(true);
  const [includeRelativeDurations, setIncludeRelativeDurations] =
    useState(false);
  const [personalNote, setPersonalNote] = useState("");

  const [streaming, setStreaming] = useState(false);
  const [outputText, setOutputText] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const summary = useMemo(
    () => buildAnonymizedCycleSummary(cycles, maxNumberOfDisplayedCycles),
    [cycles, maxNumberOfDisplayedCycles],
  );

  const previewText = useMemo(
    () =>
      formatAnonymizedWellnessInput(
        summary,
        { includeAveragesAndPhase, includeRelativeDurations },
        personalNote,
        zh,
      ),
    [
      summary,
      includeAveragesAndPhase,
      includeRelativeDurations,
      personalNote,
      zh,
    ],
  );

  // Clear sensitive reflection state immediately on sign-out / revocation / account switch.
  useEffect(() => {
    return onWellnessPurge(() => {
      abortRef.current?.abort();
      abortRef.current = null;
      setStreaming(false);
      setOutputText("");
      setPersonalNote("");
      setErrorText(null);
      setCopied(false);
    });
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleGenerate = async () => {
    if (streaming) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setStreaming(true);
    setOutputText("");
    setErrorText(null);
    setCopied(false);

    const result = await streamWellnessReflection({
      mode,
      summary,
      scope: { includeAveragesAndPhase, includeRelativeDurations },
      personalNote,
      signal: controller.signal,
      onDelta: (_delta, fullText) => {
        if (!controller.signal.aborted && abortRef.current === controller) {
          setOutputText(fullText);
        }
      },
    });

    if (controller.signal.aborted || abortRef.current !== controller) {
      return;
    }
    setStreaming(false);
    if (result.status === "connection-required") {
      // Nimi Center handles connection / slot guidance contextually — stay silent.
      return;
    }
    if (result.status === "cancelled") {
      return;
    }
    if (result.status === "error") {
      setErrorText(result.message);
      return;
    }
    setOutputText(result.text);
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    setStreaming(false);
  };

  const handleCopy = async () => {
    if (!outputText.trim() || typeof navigator === "undefined") return;
    try {
      await navigator.clipboard?.writeText(outputText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <IonPage
      style={{ backgroundColor: `var(--ion-color-background-${theme})` }}
    >
      <div
        id="wide-screen"
        className={theme}
      >
        <IonContent
          className="ion-padding"
          color={`transparent-${theme}`}
        >
          <div
            id="wellness-screen"
            className={theme}
            data-component="nimi-wellness-tab"
          >
            <div className="wellness-header-card">
              <div className="wellness-header-top">
                <h1 className="wellness-title">
                  {zh ? "私密健康洞察" : "Private Wellness"}
                </h1>
                <div className="wellness-pill-wrap">
                  <span
                    className="wellness-local-badge"
                    data-testid="wellness-model-badge"
                  >
                    <IonIcon icon={shieldCheckmarkOutline} />
                    {zh ? "可选本地或云端" : "Local or cloud"}
                  </span>
                  <nimi-model-pill slot-id={WELLNESS_SLOT_ID} />
                </div>
              </div>

              <div
                className="wellness-disclaimer"
                role="note"
                data-testid="wellness-non-medical-notice"
              >
                <p className="wellness-disclaimer-title">
                  {zh
                    ? "个人健康记录与隐私"
                    : "Personal wellness and privacy"}
                </p>
                <p>
                  {zh
                    ? "本功能仅用于个人周期趋势反思、日常自我关怀与就医提问准备，不构成医疗诊断、治疗或避孕指导；如遇严重疼痛、异常出血或健康疑虑，请及时就医。在 Nimi Center 选择模型。周期统计不含具体日期，备注会原样发送。每次使用云端模型都需要先确认，应用不会自动切换到云端。"
                    : "For personal wellness reflection and doctor visit preparation only—never medical diagnosis, treatment, or clinical contraception advice. Consult a qualified clinician for medical concerns. Choose your model in Nimi Center. Cycle metrics omit exact dates. Your note is included as written. Cloud requests always need your confirmation. Peri never switches to the cloud automatically."}
                </p>
              </div>
            </div>

            <div className="wellness-card">
              <p className="wellness-section-label">
                {zh ? "选择反思主题" : "Choose a reflection focus"}
              </p>
              <div
                className="wellness-modes"
                role="tablist"
                aria-label={zh ? "反思主题" : "Reflection focus"}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "trend-summary"}
                  className={`wellness-mode-btn ${mode === "trend-summary" ? "wellness-mode-btn--active" : ""}`}
                  disabled={streaming}
                  onClick={() => setMode("trend-summary")}
                  data-testid="wellness-mode-trend"
                >
                  {zh ? "周期趋势摘要" : "Cycle Trend Summary"}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "phase-self-care"}
                  className={`wellness-mode-btn ${mode === "phase-self-care" ? "wellness-mode-btn--active" : ""}`}
                  disabled={streaming}
                  onClick={() => setMode("phase-self-care")}
                  data-testid="wellness-mode-self-care"
                >
                  {zh ? "阶段自我关怀" : "Phase Self-Care"}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "doctor-visit-prep"}
                  className={`wellness-mode-btn ${mode === "doctor-visit-prep" ? "wellness-mode-btn--active" : ""}`}
                  disabled={streaming}
                  onClick={() => setMode("doctor-visit-prep")}
                  data-testid="wellness-mode-doctor"
                >
                  {zh ? "就医提问准备" : "Doctor Visit Prep"}
                </button>
              </div>

              <p className="wellness-section-label">
                {zh
                  ? "选择发送给模型的周期统计"
                  : "Choose cycle metrics to share"}
              </p>
              <div className="wellness-scope-list">
                <label className="wellness-checkbox-row">
                  <input
                    type="checkbox"
                    checked={includeAveragesAndPhase}
                    disabled={streaming}
                    onChange={(e) =>
                      setIncludeAveragesAndPhase(e.target.checked)
                    }
                    data-testid="wellness-scope-averages"
                  />
                  <span>
                    {zh
                      ? "匿名周期均值、波动范围与当前估算阶段（不含具体日历日期）"
                      : "Anonymized averages, cycle spread, and estimated phase (no calendar dates)"}
                  </span>
                </label>

                <label className="wellness-checkbox-row">
                  <input
                    type="checkbox"
                    checked={includeRelativeDurations}
                    disabled={streaming}
                    onChange={(e) =>
                      setIncludeRelativeDurations(e.target.checked)
                    }
                    data-testid="wellness-scope-relative"
                  />
                  <span>
                    {zh
                      ? "附带近期相对周期时长（例如：前第1周期 28天/5天，仍不含日期）"
                      : "Include recent relative durations (e.g. Cycle -1: 28d/5d, still no dates)"}
                  </span>
                </label>
              </div>

              <p className="wellness-preview-caption">
                {zh
                  ? "预览将发送的内容"
                  : "Preview what the model will receive"}
              </p>
              <div
                className="wellness-preview-box"
                data-testid="wellness-anonymized-preview"
              >
                {previewText}
              </div>

              <label
                className="wellness-section-label"
                htmlFor="wellness-personal-note"
                style={{ display: "block" }}
              >
                {zh
                  ? "补充问题（选填，将一同发送给模型）"
                  : "Optional note or question (included in your request)"}
              </label>
              <textarea
                id="wellness-personal-note"
                className="wellness-textarea"
                value={personalNote}
                disabled={streaming}
                onChange={(e) => setPersonalNote(e.target.value)}
                placeholder={
                  zh
                    ? "例如：经前容易疲倦，想了解温和的作息与休息安排，或准备下次妇科体检问题…"
                    : "e.g. Feeling low-energy before my period — gentle rest ideas, or questions for my next annual checkup..."
                }
                data-testid="wellness-note-input"
              />

              <div className="wellness-action-row">
                <button
                  type="button"
                  className="wellness-primary-btn"
                  disabled={streaming}
                  onClick={() => {
                    void handleGenerate();
                  }}
                  data-testid="wellness-generate-btn"
                >
                  {streaming
                    ? zh
                      ? "正在生成…"
                      : "Streaming reflection…"
                    : mode === "trend-summary"
                      ? zh
                        ? "生成周期趋势摘要"
                        : "Generate Cycle Trend Summary"
                      : mode === "phase-self-care"
                        ? zh
                          ? "生成阶段自我关怀建议"
                          : "Generate Phase Self-Care Reflection"
                        : zh
                          ? "生成就医提问清单"
                          : "Prepare Doctor Visit Questions"}
                </button>
                {streaming && (
                  <button
                    type="button"
                    className="wellness-secondary-btn"
                    onClick={handleCancel}
                    data-testid="wellness-cancel-btn"
                  >
                    {zh ? "停止生成" : "Cancel"}
                  </button>
                )}
              </div>

              {errorText && (
                <div
                  className="wellness-error-box"
                  role="alert"
                  data-testid="wellness-error-box"
                >
                  {errorText}
                </div>
              )}
            </div>

            {outputText && (
              <section
                className="wellness-output-card"
                aria-live="polite"
                data-testid="wellness-output-card"
              >
                <div className="wellness-output-header">
                  <p
                    className="wellness-section-label"
                    style={{ margin: 0 }}
                  >
                    {zh ? "AI 健康反思结果" : "AI Wellness Reflection"}
                  </p>
                  <div className="wellness-output-actions">
                    <button
                      type="button"
                      className="wellness-small-btn"
                      onClick={() => {
                        void handleCopy();
                      }}
                    >
                      {copied
                        ? zh
                          ? "已复制"
                          : "Copied"
                        : zh
                          ? "复制"
                          : "Copy"}
                    </button>
                    <button
                      type="button"
                      className="wellness-small-btn"
                      onClick={() => setOutputText("")}
                    >
                      {zh ? "清空" : "Clear"}
                    </button>
                  </div>
                </div>
                <div className="wellness-output-body">{outputText}</div>
              </section>
            )}

            <NimiBackupSection variant="card" />
          </div>
        </IonContent>
      </div>
    </IonPage>
  );
};

export default TabWellness;
