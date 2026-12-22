# Peri

Peri is a privacy-first, local-first menstrual cycle tracker for Nimi Desktop and Hosted Web. Track period dates, average cycle and period lengths, estimated ovulation windows, and cycle phases across 24 languages, export or import local JSON backups, reflect privately with an on-device **Nimi Private Wellness Companion**, and optionally back up your cycle history to your Nimi PC.

## First steps

1. Open Peri to begin tracking immediately in **Guest Preview**—no sign-in or account is required. On first open, mark the days of your last period (or press **Continue** to enter the calendar directly) to see your countdown, current cycle day, and phase overview.
2. Use the **Home** tab to mark a new period or tap **edit** on the calendar to adjust historical days, and open the **Details** tab to review cycle-by-cycle bars and averages.
3. Open the **Wellness** tab to run an on-device **Cycle Trend Summary**, **Phase Self-Care Reflection**, or **Doctor Visit Prep**. Review the anonymized summary preview before generating and cancel streaming output at any time.
4. To back up or restore your cycle history on your Nimi PC, open the side menu (**Menu -> Nimi PC Private Backup**) or use the backup controls at the bottom of the **Wellness** tab.

## Models and configuration

AI routing is managed by Nimi Center on your Nimi PC. Peri never asks for third-party cloud API keys.

- **Private Wellness Reflection (`wellness`, required for AI actions, on-device only):** Declared with `local_only: true` (`allowed_routes: [local]`). Nimi Runtime enforces that prompts for this slot run exclusively on a local model installed on your Nimi PC and are never sent to external cloud LLM providers. If no local model is configured yet, Nimi Center opens with on-device setup guidance.

## Privacy, medical disclaimer, and data handling

- **Not medical advice or diagnosis:** Peri's predictions and AI wellness reflections are strictly for personal wellness tracking, general self-care reflection, and preparing questions for a healthcare visit. They are **not** medical advice, diagnosis, treatment, or clinical contraception/fertility guidance. Consult a qualified healthcare professional for medical concerns, persistent irregular bleeding, severe pain, or pregnancy decisions.
- **Anonymized AI input by default:** By default, Private Wellness Reflection sends only anonymized numeric metrics (cycle count, average cycle and period durations, min/max range, current cycle day, and estimated phase—with **no exact calendar dates**) to your local Nimi PC model. You can optionally include relative past cycle lengths or a one-time personal reflection note before generating.
- **Guest Preview (before connecting Nimi):** Your cycles, theme, language, and settings stay strictly in local browser storage and are **not** synced to your Nimi PC. You can export or import `peri.json` locally from the menu at any time.
- **Nimi PC Private Health Backup & Restore (when connected):** Explicitly saves and restores `peri/v1/cycles.json` inside your connected Nimi account's Runtime managed storage (`scope.client.storage`).
- **Explicit backup & strict session isolation:** Local cycle history is never silently merged or auto-uploaded when connecting to Nimi PC—you explicitly decide when to **Back up to Nimi PC** or **Restore from Nimi PC**. Records restored from Nimi PC or edited while signed in are strictly isolated from unauthenticated guest local storage. On transient disconnects, in-flight AI streams cancel safely without touching your active cycle calendar or retained session state. On explicit sign-out, revocation, or cross-account switch, in-flight AI streams cancel immediately, in-memory AI wellness reflections clear, private Nimi PC backup metadata clears, and all account-scoped cycle records are immediately purged so zero personal records appear in guest view or another account.

## Known limitations

- **Local model required for AI Wellness Reflection:** Because the `wellness` slot enforces `local_only: true` to protect sensitive health data, cloud-only model configurations are blocked by Nimi Runtime for this slot until a local text model is selected in Nimi Center.
- **Separate Desktop and Web partitions:** Nimi Desktop (`managed-web`) and Hosted Web (`web`) maintain independent Runtime storage partitions. Use **Export config** / **Import config** (`peri.json`) to transfer copies manually between partitions.
- **Desktop/Web notifications:** Native Android local notifications from upstream Capacitor are unavailable in static Desktop and Hosted Web carriers.
- **Foreground AI streaming:** Reflections stream only while the Peri window is active and can be stopped at any time.

## Help and source

- Adapted Nimi fork: https://github.com/nimiplatform/peri
- Upstream Peri project (MIT): https://github.com/IraSoro/peri
- Issue tracker and support: https://github.com/nimiplatform/peri/issues
