import React, { useEffect, useState } from 'react';
import { Box, Text, useInput, useWindowSize } from 'ink';
import stringWidth from 'string-width';

/** Width of the marker column: a row's first line is `> ` (selected) or two blanks, then its text. */
export const MARKER_WIDTH = 2;

/** Where a row's continuation lines start, counted from the left edge of the list's content. Two cells
 * further in than the first line's text (which starts at MARKER_WIDTH), so a wrapped line reads as a
 * continuation of the row above rather than as the start of a new row - at MARKER_WIDTH it lined up
 * exactly under the first line's text and was easy to mistake for a row of its own when scrolling. */
export const CONTINUATION_INDENT = 4;

/** Border (2) plus one cell of padding on each side (2): what the list box takes from the terminal width. */
export const LIST_CHROME_WIDTH = 4;

/** Cells between the longest name and the description column in an aligned (two-column) list. */
export const NAME_GAP = 2;

/**
 * The widest the name column may grow. Without a cap, one outlier would push every description so
 * far right that little readable width is left: the "/" menu's longest row is
 * `/config-contextwindow-modelinitiatedsearches` at 44 cells, which alone would halve the room for
 * all 103 descriptions. A name at or past the cap overhangs its own row instead, so it costs that
 * row alone rather than all the others.
 *
 * On a roomy terminal the column sits out here, which is what makes a menu scan as two distinct
 * columns rather than a name with a trailing sentence. On a narrow one `MIN_DESCRIPTION_WIDTH`
 * pulls it back in.
 */
export const MAX_NAME_COLUMN = 40;

/**
 * Cells the description keeps, whatever the names want. The name column is only allowed to slide
 * right while this much room is left for the text beside it; past that the column comes back in,
 * because a wide gutter is worth nothing if the description shreds into five lines.
 *
 * 72 comes from the real command set: the longest description (`/endpoint-add`, 211 characters)
 * needs about this much to stay inside the 3-line budget src/test/pickerRows.test.ts enforces. The
 * effect is that an 80-100 column terminal keeps today's tight column, while a 120+ column one -
 * where the room genuinely exists - gets the full `MAX_NAME_COLUMN` gutter.
 */
export const MIN_DESCRIPTION_WIDTH = 72;

/**
 * Where the description column sits for a list of these names: the widest of them (capped at
 * `MAX_NAME_COLUMN`) plus `NAME_GAP`. Measured over every item, not just the visible window, so the
 * column does not shift as the list scrolls.
 *
 * `available` is the cells a first line has for text (the list's inner width less the marker). Pass
 * it and the column is pulled back in whenever sliding out would leave the description less than
 * `MIN_DESCRIPTION_WIDTH`, so a narrow terminal keeps a tight gutter and a wide one gets the full
 * one. Omit it for the unconstrained column, which is what the budget tests measure.
 */
export function descriptionColumn(
  names: Iterable<string>,
  limit: number = MAX_NAME_COLUMN,
  available?: number,
): number {
  let widest = 0;
  for (const name of names) widest = Math.max(widest, stringWidth(name));
  const column = Math.min(widest, limit) + NAME_GAP;
  if (available === undefined) return column;
  return Math.min(column, Math.max(NAME_GAP, available - MIN_DESCRIPTION_WIDTH));
}

/**
 * One aligned row: the name, padded so its description begins exactly at `column` cells in. A name
 * that already reaches the column keeps a single space before its description - that row runs long
 * rather than every other row losing width to it. A row with no description is just its name.
 */
export function alignRow(name: string, description: string, column: number): string {
  if (description === '') return name;
  return name + ' '.repeat(Math.max(1, column - stringWidth(name))) + description;
}

/**
 * Wraps one row's text into lines: the first line has `firstWidth` cells of room, every later line
 * `continuationWidth`. Greedy word wrap measured in terminal cells (wide characters count double); a word
 * that is longer than a whole line is split. Done here rather than left to the terminal because Ink cannot
 * indent only the continuation lines of auto-wrapped text, and a hanging indent is the whole point.
 */
export function wrapRow(text: string, firstWidth: number, continuationWidth: number): string[] {
  const lines: string[] = [];
  let current = '';
  let currentWidth = 0;
  let capacity = Math.max(1, firstWidth);
  const endLine = () => {
    lines.push(current);
    current = '';
    currentWidth = 0;
    capacity = Math.max(1, continuationWidth);
  };

  for (const word of text.replace(/\s*\n\s*/g, ' ').split(' ')) {
    const width = stringWidth(word);
    const needed = currentWidth === 0 ? width : currentWidth + 1 + width;
    if (needed <= capacity) {
      current = currentWidth === 0 ? word : `${current} ${word}`;
      currentWidth = needed;
      continue;
    }
    if (currentWidth > 0) endLine();
    if (width <= capacity) {
      current = word;
      currentWidth = width;
      continue;
    }
    for (const char of Array.from(word)) {
      const charWidth = stringWidth(char);
      if (currentWidth + charWidth > capacity) endLine();
      current += char;
      currentWidth += charWidth;
    }
  }
  if (current !== '' || lines.length === 0) lines.push(current);
  return lines;
}

export interface SelectListProps<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  /** The row's plain text, for a list whose rows are not a name/description pair. The list wraps it
   * itself (see `wrapRow`) and draws the `> ` marker, so a caller never renders a marker or controls
   * the wrapping. Ignored when `rowParts` is given. */
  rowText?: (item: T) => string;
  /**
   * The row as a name and its description - the shape every menu of named things should use. The
   * list pads each name to a column computed from the whole item set, so **every description in the
   * list starts at the same column** and wrapped description lines hang there too, instead of each
   * row's description starting wherever its own name happened to end.
   *
   * Preferred over `rowText`: it is what makes the pickers look like one another rather than each
   * being spaced by hand. Supplying it also colors the name via `leadColor` automatically, so a
   * caller does not need `rowLeadLength`.
   */
  rowParts?: (item: T) => { name: string; description: string };
  /** Color for all of a row's lines (a mode's own color, the highlight color on the selected row).
   * Default: the terminal's normal color. */
  rowColor?: (item: T, selected: boolean) => string | undefined;
  /** How many characters at the start of the row's text are its name, drawn in `leadColor` while the
   * rest keeps the row's color (every list of commands brightens their names, not their explanations).
   * Applies to the first line only, and not to the selected row, which has its own look. */
  rowLeadLength?: (item: T) => number;
  leadColor?: string;
  /** When set, the selected row is drawn on this background instead of in inverse video. Opt-in,
   * so the other lists keep the inverse look they were designed around. */
  selectedBackground?: string;
  /** The selected row's text color on `selectedBackground`. Default: its normal color. */
  selectedTextColor?: string;
  onSelect: (item: T) => void;
  onCancel?: () => void;
  maxVisible?: number;
  title?: string;
  borderColor?: string;
  emptyMessage?: string;
  /** Which item is highlighted when the list first opens (e.g. the currently-active mode in a
   * mode picker), instead of always starting at the top. Default 0. Clamped to a valid index. */
  initialIndex?: number;
}

const DEFAULT_MAX_VISIBLE = 20;

/**
 * Splits a label that already carries its own `name - description` (or `name — description`) into
 * the two columns. The many one-string lists built inline for `pickChoice` then line up like the
 * purpose-built pickers without every call site being rewritten.
 *
 * Splits at the FIRST separator that has a space on each side, so a hyphen inside a name
 * (`qwen3.8-27b`, `/set-mouse`) is not mistaken for one. A label with no separator is all name,
 * which draws exactly as it did before.
 */
export function partsFromLabel(label: string): { name: string; description: string } {
  const match = /^(.*?) (?:—|-) (.*)$/s.exec(label);
  return match ? { name: match[1], description: match[2] } : { name: label, description: '' };
}

/**
 * How long the command name is at the start of a row's text (`/set-mouse - ...`, or after a
 * `[x] ` / `[ ] ` checkbox), for `rowLeadLength`; 0 when the row does not start with a command.
 */
export function commandLeadLength(text: string): number {
  return /^(?:\[[ x]\] )?\/\S+/.exec(text)?.[0].length ?? 0;
}

/**
 * A generic scrollable, arrow-key-navigable selection list - the shared primitive behind
 * /resume's session picker, the "/" command palette and every other dropdown / slash-choice window,
 * meant to be reused by any future list-selection UI. The caller supplies already sorted/filtered
 * items; this component owns navigation, scrolling past `maxVisible`, the "N more above/below"
 * overflow indicators, and how rows look.
 *
 * Row contract (every list, now and in future): supply each row's text with `rowText`; the list draws
 * the marker and wraps long rows with a hanging indent (continuation lines at CONTINUATION_INDENT).
 * Keep a row's description to 1-3 lines (3 only in extreme cases) - src/test/pickerRows.test.ts
 * enforces both that and the no-own-marker rule.
 */
export function SelectList<T>({
  items,
  getKey,
  rowText,
  rowParts,
  rowColor,
  rowLeadLength,
  leadColor,
  selectedBackground,
  selectedTextColor,
  onSelect,
  onCancel,
  maxVisible = DEFAULT_MAX_VISIBLE,
  title,
  borderColor = 'cyan',
  emptyMessage = 'Nothing to show.',
  initialIndex = 0,
}: SelectListProps<T>) {
  const { columns } = useWindowSize();
  const clampedInitial = Math.max(0, Math.min(initialIndex, items.length - 1));
  const [selectedIndex, setSelectedIndex] = useState(clampedInitial);
  const [scrollOffset, setScrollOffset] = useState(0);

  // Reset to the top whenever the underlying item set actually changes (e.g. a live-filtered
  // list narrowing as the user types) - otherwise the selection could point past the end, or
  // land on a now-unrelated item.
  const itemsKey = items.map(getKey).join(' ');
  useEffect(() => {
    setSelectedIndex(clampedInitial);
    setScrollOffset(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemsKey]);

  useInput((_input, key) => {
    if (items.length === 0) {
      if (key.escape) onCancel?.();
      return;
    }
    if (key.upArrow) {
      const next = Math.max(0, selectedIndex - 1);
      setSelectedIndex(next);
      if (next < scrollOffset) setScrollOffset(next);
    } else if (key.downArrow) {
      const next = Math.min(items.length - 1, selectedIndex + 1);
      setSelectedIndex(next);
      if (next >= scrollOffset + maxVisible) setScrollOffset(next - maxVisible + 1);
    } else if (key.return) {
      onSelect(items[selectedIndex]);
    } else if (key.escape) {
      onCancel?.();
    }
  });

  if (items.length === 0) {
    return (
      <Box borderStyle="round" borderColor={borderColor} paddingX={1}>
        <Text dimColor>{emptyMessage}</Text>
      </Box>
    );
  }

  const inner = Math.max(MARKER_WIDTH + 1, columns - LIST_CHROME_WIDTH);
  // Over every item, not just the visible window, so the column stays put while the list scrolls.
  const descCol = rowParts
    ? descriptionColumn(
        items.map((item) => rowParts(item).name),
        MAX_NAME_COLUMN,
        inner - MARKER_WIDTH,
      )
    : 0;
  // An aligned row's wrapped lines hang under its description rather than at the flat indent a
  // single-string row uses, so the description reads as one block in the second column.
  const hangIndent = rowParts ? MARKER_WIDTH + descCol : CONTINUATION_INDENT;
  const visible = items.slice(scrollOffset, scrollOffset + maxVisible);
  const moreAbove = scrollOffset;
  const moreBelow = Math.max(0, items.length - (scrollOffset + maxVisible));

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={borderColor} paddingX={1}>
      {title ? (
        <Text bold color={borderColor}>
          {title}
        </Text>
      ) : null}
      {moreAbove > 0 ? <Text dimColor>↑ {moreAbove} more above</Text> : null}
      {visible.map((item, i) => {
        const isSelected = scrollOffset + i === selectedIndex;
        const color = rowColor?.(item, isSelected);
        const filled = isSelected && selectedBackground !== undefined;
        const parts = rowParts?.(item);
        const text = parts ? alignRow(parts.name, parts.description, descCol) : (rowText?.(item) ?? '');
        const lines = wrapRow(text, inner - MARKER_WIDTH, Math.max(1, inner - hangIndent));
        // An aligned row colors exactly its name; otherwise the caller says how much of the row is one.
        const leadLength = parts ? parts.name.length : rowLeadLength?.(item);
        const lead = !isSelected && leadColor && leadLength ? leadLength : 0;
        return (
          <Box key={getKey(item)} flexDirection="column">
            {lines.map((line, lineIndex) => (
              <Text
                key={lineIndex}
                color={filled ? (selectedTextColor ?? color) : color}
                backgroundColor={filled ? selectedBackground : undefined}
                inverse={isSelected && !filled}
              >
                {lineIndex === 0 ? (isSelected ? '> ' : '  ') : ' '.repeat(hangIndent)}
                {lineIndex === 0 && lead > 0 ? (
                  <>
                    <Text color={leadColor}>{line.slice(0, lead)}</Text>
                    {line.slice(lead)}
                  </>
                ) : (
                  line
                )}
              </Text>
            ))}
          </Box>
        );
      })}
      {moreBelow > 0 ? <Text dimColor>↓ {moreBelow} more below</Text> : null}
    </Box>
  );
}
