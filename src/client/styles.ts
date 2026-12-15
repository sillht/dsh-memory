/** DSH theme-aligned stylesheet for the Memory settings section. */

export const MEMORY_STYLE_ID = 'dsh-memory-client-styles'

export const memorySectionCss = `
.dsh-mem-page {
  --mem-fg: var(--dsw-alias-label-secondary, inherit);
  --mem-fg-strong: var(--dsw-alias-label-primary, inherit);
  --mem-fg-muted: var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.78));
  --mem-border: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.24)));
  --mem-divider: var(--dsw-alias-border-l1, var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.16)));
  --mem-input-border: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.28));
  --mem-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.06));
  --mem-surface: var(--dsw-alias-settings-card-fill, transparent);
  --mem-option-bg: var(--dsw-alias-bg-layer-1, Canvas);
  --mem-accent: var(--dsw-alias-state-business-primary, #5b5bd6);
  --mem-accent-soft: color-mix(in srgb, var(--dsw-alias-state-business-primary, #5b5bd6) 11%, transparent);
  --mem-accent-fg: var(--dsw-alias-label-on-color, #ffffff);
  --mem-success: var(--dsw-alias-state-success-primary, #2a9d58);
  --mem-success-soft: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2a9d58) 10%, transparent);
  --mem-warn: var(--dsw-alias-state-warn-primary, #c88c28);
  --mem-warn-soft: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #c88c28) 10%, transparent);
  --mem-danger: var(--dsw-alias-state-error-primary, #c85252);
  --mem-danger-soft: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c85252) 10%, transparent);
  --mem-radius-box: var(--dsw-radius-xl, var(--dsw-radius-lg, 12px));
  --mem-radius-md: var(--dsw-radius-md, 8px);
  --mem-radius-sm: var(--dsw-radius-sm, 6px);
  --mem-font-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);

  display: grid;
  gap: 18px;
  width: 100%;
  max-width: 720px;
  min-width: 0;
  box-sizing: border-box;
  padding: 20px 24px 28px;
  color: var(--mem-fg);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
}

@media (prefers-color-scheme: dark) {
  .dsh-mem-page {
    --mem-accent: var(--dsw-alias-state-business-primary, #7c7cf0);
    --mem-accent-soft: color-mix(in srgb, var(--dsw-alias-state-business-primary, #7c7cf0) 14%, transparent);
    --mem-success: var(--dsw-alias-state-success-primary, #4cc38a);
    --mem-success-soft: color-mix(in srgb, var(--dsw-alias-state-success-primary, #4cc38a) 14%, transparent);
    --mem-warn: var(--dsw-alias-state-warn-primary, #e5a93c);
    --mem-warn-soft: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e5a93c) 14%, transparent);
    --mem-danger: var(--dsw-alias-state-error-primary, #e56b6b);
    --mem-danger-soft: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e56b6b) 14%, transparent);
  }
}

.dsh-mem-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
}

.dsh-mem-header-left {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 12px;
  min-width: 0;
}

.dsh-mem-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--mem-fg-strong);
}

.dsh-mem-status-line {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  color: var(--mem-fg-muted);
}

.dsh-mem-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--mem-accent);
  flex: none;
}

.dsh-mem-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 22px;
  border-bottom: 1px solid var(--mem-divider);
  max-width: 100%;
  min-width: 0;
}

.dsh-mem-tab {
  position: relative;
  appearance: none;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  margin: 0 0 -1px;
  padding: 0 0 8px;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  color: var(--mem-fg-muted);
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease;
}

.dsh-mem-tab:hover {
  color: var(--mem-fg-strong);
}

.dsh-mem-tab[data-active="true"] {
  color: var(--mem-fg-strong);
  font-weight: 600;
  border-bottom-color: var(--mem-accent);
}

.dsh-mem-section {
  display: grid;
  gap: 14px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
}

.dsh-mem-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dsh-mem-pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 5px 11px;
  border-radius: var(--mem-radius-md);
  border: 1px solid var(--mem-border);
  background: transparent;
  color: var(--mem-fg);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.dsh-mem-pill:hover {
  background: var(--mem-hover);
  color: var(--mem-fg-strong);
}

.dsh-mem-pill[data-active="true"] {
  border-color: var(--mem-accent);
  background: var(--mem-accent-soft);
  color: var(--mem-fg-strong);
  font-weight: 600;
}

.dsh-mem-pill-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-mem-pill-count {
  color: var(--mem-fg-muted);
  font-weight: 400;
  flex: none;
}

.dsh-mem-box {
  background: var(--mem-surface);
  border: 1px solid var(--mem-border);
  border-radius: var(--mem-radius-box);
  overflow: hidden;
  min-width: 0;
}

.dsh-mem-row {
  border-bottom: 1px solid var(--mem-divider);
  min-width: 0;
}

.dsh-mem-row:last-child {
  border-bottom: none;
}

.dsh-mem-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 16px;
  min-width: 0;
}

.dsh-mem-toolbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.dsh-mem-index-drawer {
  padding: 12px 16px;
  font-family: var(--mem-font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: var(--mem-fg-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.dsh-mem-index-heading {
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  color: var(--mem-fg-strong);
  margin-bottom: 6px;
}

.dsh-mem-record-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 16px;
  min-width: 0;
  transition: background-color 120ms ease;
}

.dsh-mem-record-head:hover {
  background: var(--mem-hover);
}

.dsh-mem-record-toggle {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}

.dsh-mem-record-name {
  font-weight: 600;
  color: var(--mem-fg-strong);
  flex: none;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-mem-record-desc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--mem-fg-muted);
}

.dsh-mem-record-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.dsh-mem-chevron-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--mem-radius-sm);
  background: transparent;
  color: var(--mem-fg-strong);
  cursor: pointer;
  transition: transform 150ms ease, background-color 120ms ease;
}

.dsh-mem-chevron-btn:hover {
  background: var(--mem-hover);
}

.dsh-mem-chevron-btn[data-expanded="true"] {
  transform: rotate(90deg);
}

.dsh-mem-record-body {
  display: grid;
  gap: 10px;
  padding: 4px 16px 16px;
  min-width: 0;
}

.dsh-mem-field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr));
  gap: 10px;
  min-width: 0;
}

.dsh-mem-field {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.dsh-mem-field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--mem-fg-muted);
}

.dsh-mem-input,
.dsh-mem-textarea {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid var(--mem-input-border);
  border-radius: var(--mem-radius-md);
  background: transparent;
  color: var(--mem-fg-strong);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  outline: none;
  transition: border-color 120ms ease;
}

.dsh-mem-input:focus,
.dsh-mem-textarea:focus {
  border-color: var(--mem-accent);
}

.dsh-mem-input option {
  background: var(--mem-option-bg);
  color: var(--mem-fg-strong);
}

.dsh-mem-input-mono {
  font-family: var(--mem-font-mono);
}

.dsh-mem-textarea {
  display: block;
  min-height: 130px;
  resize: vertical;
  font-family: var(--mem-font-mono);
}

.dsh-mem-global-editor {
  display: block;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 280px;
  box-sizing: border-box;
  padding: 14px 16px;
  border: 0;
  background: transparent;
  color: var(--mem-fg-strong);
  font-family: var(--mem-font-mono);
  font-size: 13px;
  line-height: 1.6;
  resize: vertical;
  outline: none;
}

.dsh-mem-session-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 12px 16px;
  min-width: 0;
}

.dsh-mem-session-main {
  display: grid;
  gap: 3px;
  flex: 1 1 260px;
  min-width: 0;
}

.dsh-mem-session-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dsh-mem-session-title {
  font-weight: 600;
  color: var(--mem-fg-strong);
  overflow-wrap: anywhere;
}

.dsh-mem-session-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  font-size: 12px;
  color: var(--mem-fg-muted);
  min-width: 0;
  overflow-wrap: anywhere;
}

.dsh-mem-session-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex: none;
}

.dsh-mem-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 16px;
  min-width: 0;
}

.dsh-mem-setting-text {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.dsh-mem-setting-label {
  font-weight: 600;
  color: var(--mem-fg-strong);
}

.dsh-mem-setting-help {
  font-size: 12px;
  color: var(--mem-fg-muted);
  overflow-wrap: anywhere;
}

.dsh-mem-setting-help-inline {
  font-weight: 400;
  margin-left: 8px;
}

.dsh-mem-select-borderless {
  appearance: auto;
  max-width: 240px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  border: 0;
  background: transparent;
  color: var(--mem-fg-strong);
  font: inherit;
  font-size: 13px;
  text-align: right;
  cursor: pointer;
  outline: none;
  padding: 4px 2px;
}

.dsh-mem-select-borderless option {
  background: var(--mem-option-bg);
  color: var(--mem-fg-strong);
}

.dsh-mem-switch {
  appearance: none;
  position: relative;
  width: 36px;
  height: 20px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--mem-input-border);
  background: transparent;
  cursor: pointer;
  flex: none;
  transition: background-color 150ms ease, border-color 150ms ease;
}

.dsh-mem-switch[data-checked="true"] {
  background: var(--mem-accent);
  border-color: var(--mem-accent);
}

.dsh-mem-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dsh-mem-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: var(--mem-fg-muted);
  transition: transform 150ms ease, background-color 150ms ease;
}

.dsh-mem-switch[data-checked="true"]::after {
  transform: translateX(16px);
  background: var(--mem-accent-fg);
}

.dsh-mem-btn,
.dsh-mem-btn-accent,
.dsh-mem-btn-text,
.dsh-mem-btn-danger {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
}

.dsh-mem-btn {
  padding: 4px 10px;
  border-radius: var(--mem-radius-sm);
  border: 1px solid var(--mem-border);
  background: transparent;
  color: var(--mem-fg-strong);
  font-weight: 500;
}

.dsh-mem-btn:hover:not(:disabled) {
  background: var(--mem-hover);
}

.dsh-mem-btn-accent {
  padding: 5px 13px;
  border-radius: var(--mem-radius-sm);
  border: 1px solid var(--mem-accent);
  background: var(--mem-accent-soft);
  color: var(--mem-fg-strong);
  font-weight: 500;
}

.dsh-mem-btn-accent:hover:not(:disabled) {
  opacity: 0.85;
}

.dsh-mem-btn-text {
  padding: 3px 6px;
  border: 0;
  border-radius: var(--mem-radius-sm);
  background: transparent;
  color: var(--mem-fg-muted);
}

.dsh-mem-btn-text:hover:not(:disabled) {
  color: var(--mem-fg-strong);
  background: var(--mem-hover);
}

.dsh-mem-btn-text[data-active="true"] {
  color: var(--mem-accent);
  font-weight: 600;
}

.dsh-mem-btn-danger {
  padding: 3px 7px;
  border: 0;
  border-radius: var(--mem-radius-sm);
  background: transparent;
  color: var(--mem-danger);
}

.dsh-mem-btn-danger:hover:not(:disabled) {
  background: var(--mem-danger-soft);
}

.dsh-mem-btn:disabled,
.dsh-mem-btn-accent:disabled,
.dsh-mem-btn-text:disabled,
.dsh-mem-btn-danger:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.dsh-mem-tag {
  display: inline-flex;
  align-items: center;
  width: fit-content;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--mem-border);
  color: var(--mem-fg-muted);
  font-size: 11px;
  line-height: 1.4;
}

.dsh-mem-tag[data-tone="accent"] {
  border-color: var(--mem-accent);
  background: var(--mem-accent-soft);
  color: var(--mem-fg-strong);
  font-weight: 500;
}

.dsh-mem-tag[data-tone="success"] {
  border-color: color-mix(in srgb, var(--mem-success) 45%, transparent);
  background: var(--mem-success-soft);
  color: var(--mem-success);
  font-weight: 500;
}

.dsh-mem-tag[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--mem-warn) 48%, transparent);
  background: var(--mem-warn-soft);
  color: var(--mem-warn);
  font-weight: 500;
}

.dsh-mem-tag[data-tone="error"] {
  border-color: color-mix(in srgb, var(--mem-danger) 48%, transparent);
  background: var(--mem-danger-soft);
  color: var(--mem-danger);
  font-weight: 500;
}

.dsh-mem-session-guidance {
  margin: 4px 0 0;
  padding: 5px 9px;
  border-radius: var(--mem-radius-sm);
  border-left: 2px solid var(--mem-border);
  background: var(--mem-hover);
  font-size: 12px;
  line-height: 1.5;
  color: var(--mem-fg);
}

.dsh-mem-session-guidance[data-tone="warn"] {
  border-left-color: var(--mem-warn);
  background: var(--mem-warn-soft);
}

.dsh-mem-session-guidance[data-tone="error"] {
  border-left-color: var(--mem-danger);
  background: var(--mem-danger-soft);
}

.dsh-mem-footer {
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 12px;
  min-width: 0;
  padding: 10px 14px;
  border-radius: var(--mem-radius-md);
  border: 1px solid var(--mem-border);
  background: var(--mem-option-bg);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.dsh-mem-footer[data-dirty="true"] {
  border-color: color-mix(in srgb, var(--mem-accent) 45%, var(--mem-border));
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.08);
}

.dsh-mem-footer-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.dsh-mem-save-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--mem-border);
  font-size: 12px;
  color: var(--mem-fg-muted);
  background: transparent;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease;
}

.dsh-mem-save-badge[data-dirty="true"] {
  border-color: var(--mem-accent);
  background: var(--mem-accent-soft);
  color: var(--mem-fg-strong);
  font-weight: 600;
}

.dsh-mem-save-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--mem-fg-muted);
  opacity: 0.45;
}

.dsh-mem-save-badge[data-dirty="true"] .dsh-mem-save-dot {
  background: var(--mem-accent);
  opacity: 1;
}

.dsh-mem-alert {
  margin: 0;
  padding: 10px 14px;
  border-radius: var(--mem-radius-md);
  border: 1px solid color-mix(in srgb, var(--mem-danger) 40%, transparent);
  background: var(--mem-danger-soft);
  color: var(--mem-danger);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.dsh-mem-warn {
  margin: 0;
  padding: 10px 14px;
  border-radius: var(--mem-radius-md);
  border: 1px solid color-mix(in srgb, var(--mem-warn) 40%, transparent);
  background: var(--mem-warn-soft);
  color: var(--mem-fg-strong);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.dsh-mem-empty {
  padding: 16px;
  color: var(--mem-fg-muted);
  font-size: 13px;
}

.dsh-mem-mono {
  font-family: var(--mem-font-mono);
}
`

/** Inject or update the scoped stylesheet in document.head (no-op in non-DOM environments). */
export function ensureMemoryStyles(): void {
  const doc = globalThis.document
  if (doc === undefined || doc.head === undefined) return
  const existing = doc.getElementById?.(MEMORY_STYLE_ID)
  if (existing !== null && existing !== undefined) {
    if (existing.textContent !== memorySectionCss) {
      existing.textContent = memorySectionCss
    }
    return
  }
  const style = doc.createElement('style')
  style.id = MEMORY_STYLE_ID
  style.textContent = memorySectionCss
  doc.head.appendChild(style)
}
