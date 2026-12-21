import { chordLabel } from "./moduleCommands";
import { t } from "./i18n";

export interface ShortcutItem {
  keys: string[];
  label: string;
}
export interface ShortcutGroup {
  group: string;
  items: ShortcutItem[];
}
export interface ShortcutOptions {
  /** Apple device: ⌘ and ⌥ instead of Ctrl and Alt */
  apple: boolean;
  /** "p" while the pinboard lives somewhere */
  pinboard?: boolean;
  /** "d" the TODO list */
  todos?: boolean;
  /** "a" while the account may use the Desk's chat */
  askAi?: boolean;
  /** The running modules' commands, labelled already */
  modules?: readonly { keys: string; label: string; module: string }[];
}

/** The command palette's shortcut, as the platform writes it. */
export const paletteShortcut = (apple: boolean): string => (apple ? "⌘K" : "Ctrl K");

/**
 * Every keyboard shortcut of the app, grouped: the one source of the "?" help dialog (src/lib/shortcuts.ts)
 * and of the public site's shortcuts page (site/build.tsx). Pure: no browser, no hooks.
 */
export function shortcutGroups({ apple, pinboard = true, todos = true, askAi = true, modules = [] }: ShortcutOptions): ShortcutGroup[] {
  const altShift = apple ? ["⌥", "⇧"] : ["Alt", "Shift"];
  return [
    {
      group: t("ui.shortcuts.general"),
      items: [
        { keys: ["t"], label: t("ui.shortcuts.startTimer") },
        { keys: ["f"], label: t("ui.shortcuts.focus") },
        { keys: ["z"], label: t("ui.shortcuts.screensaver") },
        { keys: ["n"], label: t("ui.shortcuts.notifications") },
        { keys: ["i"], label: t("ui.shortcuts.newIssue") },
        ...(pinboard
          ? [
              { keys: ["p"], label: t("ui.shortcuts.pinboard") },
              { keys: ["/"], label: t("ui.shortcuts.pinboardSearch") },
            ]
          : []),
        ...(todos
          ? [
              { keys: ["d"], label: t("ui.shortcuts.todos") },
              { keys: ["/"], label: t("ui.shortcuts.todosCapture") },
            ]
          : []),
        { keys: [paletteShortcut(apple)], label: t("ui.shortcuts.search") },
        { keys: ["?"], label: t("ui.shortcuts.show") },
        { keys: ["["], label: t("ui.shortcuts.sidebar") },
      ],
    },
    {
      group: t("ui.shortcuts.navigation"),
      items: [
        { keys: ["g", "d"], label: t("ui.nav.dashboard") },
        { keys: ["g", "b"], label: t("ui.nav.board") },
        { keys: ["g", "i"], label: t("ui.nav.issues") },
        { keys: ["g", "e"], label: t("ui.nav.desk") },
        { keys: ["g", "n"], label: t("ui.nav.notes") },
        { keys: ["g", "t"], label: t("ui.nav.timesheet") },
        { keys: ["g", "r"], label: t("ui.nav.reports") },
      ],
    },
    {
      group: t("ui.shortcuts.list"),
      items: [
        { keys: ["/"], label: t("ui.shortcuts.searchList") },
        { keys: ["j", "k"], label: t("ui.shortcuts.nextRow") },
        { keys: [t("ui.keys.enter")], label: t("ui.shortcuts.openIssue") },
        { keys: ["t"], label: t("ui.shortcuts.startRow") },
        { keys: ["s", "h"], label: t("ui.shortcuts.favHide") },
        { keys: ["x"], label: t("ui.shortcuts.pickRow") },
        { keys: ["Esc"], label: t("ui.shortcuts.clearSelection") },
      ],
    },
    {
      group: t("ui.shortcuts.issue"),
      items: [
        { keys: ["t"], label: t("ui.shortcuts.startThis") },
        { keys: ["l"], label: t("ui.shortcuts.logTime") },
        { keys: ["s"], label: t("ui.shortcuts.toggleFav") },
        { keys: ["h"], label: t("ui.shortcuts.toggleHide") },
        { keys: ["c"], label: t("ui.shortcuts.copyKey") },
        { keys: ["b"], label: t("ui.shortcuts.copyBranch") },
        { keys: ["m"], label: t("ui.shortcuts.copyCommit") },
        { keys: [...altShift, "← ↑ → ↓"], label: t("ui.shortcuts.sendToDesk") },
        { keys: [apple ? "⌘" : "Ctrl", t("ui.keys.enter")], label: t("ui.shortcuts.postComment") },
      ],
    },
    {
      group: t("ui.shortcuts.desk"),
      items: [
        { keys: ["1–6"], label: t("ui.shortcuts.focusPane") },
        { keys: ["x"], label: t("ui.shortcuts.closePane") },
        { keys: ["Esc"], label: t("ui.shortcuts.restorePane") },
        { keys: [...altShift, "← ↑ → ↓"], label: t("ui.shortcuts.snapPane") },
        { keys: [t("ui.keys.space")], label: t("ui.shortcuts.movePane") },
        { keys: ["⇧", t("ui.keys.click")], label: t("ui.shortcuts.openBeside") },
        ...(askAi ? [{ keys: ["a"], label: t("ui.shortcuts.askAi") }] : []),
      ],
    },
    ...(modules.length
      ? [{ group: t("ui.shortcuts.modules"), items: modules.map(m => ({ keys: chordLabel(m.keys, apple), label: `${m.module}: ${m.label}` })) }]
      : []),
  ];
}

/** Every shortcut (all optional ones on, no module commands) with its keys on Apple devices and elsewhere, for the public site. */
export function shortcutsByPlatform(): { group: string; items: { label: string; mac: string[]; other: string[] }[] }[] {
  const other = shortcutGroups({ apple: false });
  return shortcutGroups({ apple: true }).map((g, gi) => ({
    group: g.group,
    items: g.items.map((i, ii) => ({ label: i.label, mac: i.keys, other: other[gi]?.items[ii]?.keys ?? i.keys })),
  }));
}
