/**
 * skillConfig.ts - the Skill Configuration dialog opened from the tab bar.
 *
 * The dialog edits `.axle/.skill.config`, the file that feeds the access_db,
 * curl, ssh and scp skills. It shows ONE TAB PER SKILL, and each tab lists that
 * skill's config items. Every item is rendered as an editable card, so adding
 * (Add Item), modifying (typing) and removing (Delete) all happen in one place,
 * and pressing Save persists the whole document.
 *
 * Edits are made on a WORKING COPY: nothing is written until Save is pressed,
 * so Cancel (or Escape, or clicking outside) discards every change. The whole
 * document is then persisted through window.axle.saveSkillConfigs in a single
 * round-trip, which keeps the on-disk shape identical to the file the skills
 * already read.
 */
import { FullSkillConfig, SkillConfigEntry, SkillConfigItem } from './common/common';
import { ICON_SETTINGS, FILE_DELETE_ICON_PATH, FILE_COPY_ICON_PATH } from './icons';

/**
 * Add-item glyph: the SAME plus the tab-bar '+' button draws (two rounded
 * strokes in a 24-unit viewBox), so the dialog's add affordance reads
 * identically to the model tab bar. `currentColor` lets it inherit the
 * button's accent blue and hover state.
 */
const PLUS_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ' +
  'focusable="false"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';

/**
 * Delete glyph: the shared bin-with-a-lid artwork from icons.ts
 * (FILE_DELETE_ICON_PATH), wrapped in its native 16-unit viewBox so it scales
 * with the button text through currentColor.
 */
const DELETE_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ' +
  'focusable="false">' +
  FILE_DELETE_ICON_PATH +
  '</svg>';

/**
 * Copy glyph: the shared two-overlapping-pages artwork from icons.ts
 * (FILE_COPY_ICON_PATH), wrapped in its native 16-unit viewBox so it scales
 * with the button through currentColor.
 */
const COPY_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
  'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ' +
  'focusable="false">' +
  FILE_COPY_ICON_PATH +
  '</svg>';

type SkillKey = 'access_db' | 'curl' | 'ssh' | 'scp';

interface FieldDef {
  key: string;
  label: string;
  secret?: boolean;
}

const SKILL_ORDER: SkillKey[] = ['access_db', 'curl', 'ssh', 'scp'];

const SKILL_LABELS: Record<SkillKey, string> = {
  access_db: 'Access DB',
  curl: 'Curl',
  ssh: 'SSH',
  scp: 'SCP',
};

const SSH_FIELDS: FieldDef[] = [
  { key: 'host', label: 'Host' },
  { key: 'port', label: 'Port' },
  { key: 'user_name', label: 'User' },
  { key: 'auth_type', label: 'Auth Type' },
  { key: 'pass', label: 'Password', secret: true },
  { key: 'key_file', label: 'Key File' },
];

const SKILL_FIELDS: Record<SkillKey, FieldDef[]> = {
  access_db: [
    { key: 'db_name', label: 'Database' },
    { key: 'host', label: 'Host' },
    { key: 'port', label: 'Port' },
    { key: 'user_name', label: 'User' },
    { key: 'pass', label: 'Password', secret: true },
    { key: 'type', label: 'Type' },
  ],
  curl: [{ key: 'auth_string', label: 'Auth String', secret: true }],
  ssh: SSH_FIELDS,
  scp: SSH_FIELDS,
};

/** Deep-ish copy of the config so edits never touch the object we loaded. */
function cloneConfig(cfg: FullSkillConfig): FullSkillConfig {
  const out: FullSkillConfig = { skill_configs: [] };
  for (const entry of cfg.skill_configs ?? []) {
    const items: SkillConfigItem[] = [];
    for (const item of entry.config_items ?? []) {
      items.push({ name: item.name, value: { ...item.value } });
    }
    out.skill_configs.push({ skill: entry.skill, config_items: items });
  }
  return out;
}

/** Ensure every known skill has an entry in the working copy. */
function ensureEntries(cfg: FullSkillConfig): void {
  for (const skill of SKILL_ORDER) {
    if (!cfg.skill_configs.some((e) => e.skill === skill)) {
      cfg.skill_configs.push({ skill, config_items: [] });
    }
  }
}

/** Return the entry for a skill, creating an empty one when missing. */
function getEntry(cfg: FullSkillConfig, skill: SkillKey): SkillConfigEntry {
  const found = cfg.skill_configs.find((e) => e.skill === skill);
  if (found) {
    return found;
  }
  const created: SkillConfigEntry = { skill, config_items: [] };
  cfg.skill_configs.push(created);
  return created;
}

let overlayEl: HTMLElement | null = null;

/** Open the Skill Configuration dialog (idempotent while already open). */
export async function openSkillConfigDialog(): Promise<void> {
  if (overlayEl) {
    return;
  }

  let loaded: FullSkillConfig;
  try {
    loaded = await window.axle.getSkillConfigs();
  } catch {
    loaded = { skill_configs: [] };
  }
  const working = cloneConfig(loaded);
  ensureEntries(working);

  let activeSkill: SkillKey = SKILL_ORDER[0];

  const overlay = document.createElement('div');
  overlay.className = 'skill-config-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'skill-config-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  overlay.appendChild(dialog);

  // ---- header ----
  const header = document.createElement('div');
  header.className = 'skill-config-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'skill-config-title';
  const titleIcon = document.createElement('span');
  titleIcon.className = 'skill-config-title-icon';
  titleIcon.innerHTML = ICON_SETTINGS;
  const titleText = document.createElement('span');
  titleText.textContent = 'Skill Configuration';
  titleWrap.appendChild(titleIcon);
  titleWrap.appendChild(titleText);
  header.appendChild(titleWrap);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'skill-config-close';
  closeBtn.type = 'button';
  closeBtn.textContent = '\u00d7';
  closeBtn.title = 'Close';
  header.appendChild(closeBtn);
  dialog.appendChild(header);

  // ---- tabs ----
  const tabsBar = document.createElement('div');
  tabsBar.className = 'skill-config-tabs';
  const tabButtons: Record<string, HTMLButtonElement> = {};
  for (const skill of SKILL_ORDER) {
    const tab = document.createElement('button');
    tab.className = 'skill-config-tab';
    tab.type = 'button';
    tab.textContent = SKILL_LABELS[skill];
    tab.addEventListener('click', () => {
      activeSkill = skill;
      updateTabs();
      renderBody();
    });
    tabButtons[skill] = tab;
    tabsBar.appendChild(tab);
  }
  dialog.appendChild(tabsBar);

  function updateTabs(): void {
    for (const skill of SKILL_ORDER) {
      tabButtons[skill].classList.toggle('active', skill === activeSkill);
    }
  }

  // ---- body ----
  const body = document.createElement('div');
  body.className = 'skill-config-body';
  dialog.appendChild(body);

  function renderBody(): void {
    body.innerHTML = '';
    const entry = getEntry(working, activeSkill);
    const fields = SKILL_FIELDS[activeSkill];

    if (entry.config_items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'skill-config-empty';
      empty.textContent = 'No configuration yet. Click "Add Item" to create one.';
      body.appendChild(empty);
    }

    entry.config_items.forEach((item, index) => {
      body.appendChild(
        buildItemCard(
          item,
          fields,
          () => {
            const duplicate: SkillConfigItem = { name: '', value: { ...item.value } };
            entry.config_items.splice(index + 1, 0, duplicate);
            renderBody();
          },
          () => {
            entry.config_items.splice(index, 1);
            renderBody();
          }
        )
      );
    });

    const addRow = document.createElement('div');
    addRow.className = 'skill-config-add-row';
    const addBtn = document.createElement('button');
    addBtn.className = 'skill-config-add';
    addBtn.type = 'button';
    addBtn.innerHTML = PLUS_SVG;
    addBtn.title = 'Add Item';
    addBtn.setAttribute('aria-label', 'Add Item');
    addBtn.addEventListener('click', () => {
      const blank: SkillConfigItem = { name: '', value: {} };
      for (const f of fields) {
        blank.value[f.key] = '';
      }
      entry.config_items.push(blank);
      renderBody();
    });
    addRow.appendChild(addBtn);
    body.appendChild(addRow);
  }

  // ---- footer ----
  const footer = document.createElement('div');
  footer.className = 'skill-config-footer';

  const status = document.createElement('span');
  status.className = 'skill-config-status';

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'skill-config-btn';
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';

  const saveBtn = document.createElement('button');
  saveBtn.className = 'skill-config-btn primary';
  saveBtn.type = 'button';
  saveBtn.textContent = 'Save';

  footer.appendChild(status);
  footer.appendChild(cancelBtn);
  footer.appendChild(saveBtn);
  dialog.appendChild(footer);

  // ---- behaviour ----
  function close(): void {
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
    overlayEl = null;
  }

  function onKeydown(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      close();
    }
  }

  closeBtn.addEventListener('click', close);
  cancelBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', (ev: MouseEvent) => {
    if (ev.target === overlay) {
      close();
    }
  });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    status.textContent = 'Saving...';
    status.classList.remove('error');
    try {
      const result = await window.axle.saveSkillConfigs(working);
      if (result && result.ok === false) {
        status.textContent = result.error || 'Failed to save.';
        status.classList.add('error');
        saveBtn.disabled = false;
        return;
      }
      status.textContent = 'Saved.';
      window.setTimeout(close, 450);
    } catch {
      status.textContent = 'Failed to save.';
      status.classList.add('error');
      saveBtn.disabled = false;
    }
  });

  document.addEventListener('keydown', onKeydown);

  document.body.appendChild(overlay);
  overlayEl = overlay;
  updateTabs();
  renderBody();
}

/** Build one editable config-item card (name field + one input per skill field). */
function buildItemCard(
  item: SkillConfigItem,
  fields: FieldDef[],
  onCopy: () => void,
  onDelete: () => void
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'skill-config-item';

  const cardHead = document.createElement('div');
  cardHead.className = 'skill-config-item-head';

  const nameInput = document.createElement('input');
  nameInput.className = 'skill-config-name';
  nameInput.type = 'text';
  nameInput.placeholder = 'Name';
  nameInput.value = item.name;
  nameInput.addEventListener('input', () => {
    item.name = nameInput.value;
  });
  cardHead.appendChild(nameInput);

  const copyBtn = document.createElement('button');
  copyBtn.className = 'skill-config-copy';
  copyBtn.type = 'button';
  copyBtn.innerHTML = COPY_SVG;
  copyBtn.title = 'Copy';
  copyBtn.setAttribute('aria-label', 'Copy');
  copyBtn.addEventListener('click', onCopy);
  cardHead.appendChild(copyBtn);

  const delBtn = document.createElement('button');
  delBtn.className = 'skill-config-delete';
  delBtn.type = 'button';
  delBtn.innerHTML = DELETE_SVG;
  delBtn.title = 'Delete';
  delBtn.setAttribute('aria-label', 'Delete');
  delBtn.addEventListener('click', onDelete);
  cardHead.appendChild(delBtn);

  card.appendChild(cardHead);

  const grid = document.createElement('div');
  grid.className = 'skill-config-fields';
  for (const f of fields) {
    const fieldWrap = document.createElement('label');
    fieldWrap.className = 'skill-config-field';

    const label = document.createElement('span');
    label.className = 'skill-config-field-label';
    label.textContent = f.label;
    fieldWrap.appendChild(label);

    const input = document.createElement('input');
    input.type = f.secret ? 'password' : 'text';
    input.className = 'skill-config-input';
    input.value = item.value[f.key] ?? '';
    input.addEventListener('input', () => {
      item.value[f.key] = input.value;
    });
    fieldWrap.appendChild(input);

    grid.appendChild(fieldWrap);
  }
  card.appendChild(grid);

  return card;
}
