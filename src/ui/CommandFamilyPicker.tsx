import React from 'react';
import { SelectList } from './SelectList.js';
import type { CommandInfo } from './slashCommand.js';
import { SELECTED_ROW_BACKGROUND, SELECTED_ROW_TEXT } from './highlightColor.js';
import { theme } from './theme.js';

export interface CommandFamilyPickerProps {
  title: string;
  commands: readonly CommandInfo[];
  onSelect: (command: CommandInfo) => void;
  onCancel: () => void;
  /** The configurable "/" highlight color (default amber, /config-highlightcolor) - see
   * App.tsx's own doc comment on the prop it threads this down from. */
  highlightColor: string;
}

/**
 * The picker behind `/set` (every `/set-*` command) and, later, `/config` (every `/config-*`
 * command) - browsing a whole hidden command family at once, since neither family shows up in
 * the main "/" palette (see `CommandInfo.hidden`'s doc comment in slashCommand.ts). Selecting an
 * entry doesn't run it directly - the caller decides what "select" means (e.g. App.tsx prefills
 * the input box with the command's name so the user can type its argument before submitting),
 * same separation `/mode`'s picker keeps from `/mode` itself.
 */
export function CommandFamilyPicker({
  title,
  commands,
  onSelect,
  onCancel,
  highlightColor,
}: CommandFamilyPickerProps) {
  return (
    <SelectList
      items={commands}
      getKey={(c) => c.name}
      title={title}
      borderColor={highlightColor}
      onSelect={onSelect}
      onCancel={onCancel}
      rowText={(c) => `${c.name} — ${c.description}`}
      // The same look as the "/" menu: brighter command names, the same selected-row fill.
      selectedBackground={SELECTED_ROW_BACKGROUND}
      selectedTextColor={SELECTED_ROW_TEXT}
      rowLeadLength={(c) => c.name.length}
      leadColor={theme.text}
    />
  );
}
