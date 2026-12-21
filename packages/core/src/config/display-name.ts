import { z } from 'zod';

import { unsafeCodePoint } from '../text-escape.js';

/**
 * `display_name` (docs/internal/config.md, "Display names"): what people read in place of a
 * task's name or an event type. Only a label: nothing matches, routes or is stored by it.
 */

/** The longest `display_name`: it stands inside a sentence. */
export const DISPLAY_NAME_CHARS = 80;

/** One line of visible text: a confirmation question shows it, so it must read as what it is. */
export const DisplayName = z
  .string()
  .trim()
  .min(1)
  .max(DISPLAY_NAME_CHARS)
  .refine((s) => !Array.from(s).some((ch) => unsafeCodePoint(ch.codePointAt(0) ?? 0)), {
    message:
      'a display name is one line of visible text: no line breaks, control or invisible characters (some emoji carry one)',
  });

export interface NameClash {
  field: 'name' | 'display_name';
  message: string;
}

/**
 * Checks tasks one after another: a display name must differ, whatever its case, from every
 * other task's name and display name, or a person could not tell which task a sentence or a
 * confirmation question means. A repeated `name` is the caller's to report.
 */
export function nameClashes(): (task: {
  name: string;
  display_name?: string | undefined;
}) => NameClash[] {
  const names = new Set<string>();
  /** Folded display name → the task that has it. */
  const displays = new Map<string, string>();
  const fold = (s: string): string => s.normalize('NFKC').toLowerCase();
  return ({ name, display_name: display }) => {
    const out: NameClash[] = [];
    const owner = displays.get(fold(name));
    if (owner !== undefined && owner !== name) {
      out.push({
        field: 'name',
        message: `"${name}" is the display name of task "${owner}": people could not tell the two apart`,
      });
    }
    names.add(name);
    if (display !== undefined) {
      const key = fold(display);
      const other = displays.get(key) ?? (names.has(key) ? key : undefined);
      if (other !== undefined && other !== name) {
        out.push({
          field: 'display_name',
          message: `display name "${display}" already means task "${other}": people could not tell the two apart`,
        });
      } else {
        displays.set(key, name);
      }
    }
    return out;
  };
}
