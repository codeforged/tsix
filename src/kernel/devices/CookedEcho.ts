/**
 * Terminal output that erases what cooked mode echoed for `line` (Ctrl+U).
 * Escape sequences (arrow keys) were never visible, so they are not counted.
 */
export function eraseEchoedLine(line: string): string {
    const visible = line.replace(/\x1b(\[[^\x40-\x7e]*[\x40-\x7e]?|.)?/g, "").replace(/[^\t\x20-\x7e]/g, "");
    return "\b \b".repeat(visible.length);
}
