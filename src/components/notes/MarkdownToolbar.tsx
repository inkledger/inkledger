import {
  ClipboardCopy,
  Code2,
  Eye,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  Pencil,
  Quote,
  Redo2,
  SquareCode,
  Strikethrough,
  Save,
  Sparkles,
  Undo2,
} from "lucide-react";
import { Bold } from "@/components/app/icons";
import { Button } from "@/components/ui/button";
import { t, type MessageKey } from "@/i18n";
import type { MarkdownCommand } from "./markdownEdit";

const commands: {
  command: MarkdownCommand;
  icon: typeof Bold;
  /** Said when drawn (never at module level: the locale, or the text itself, may come later). */
  label: MessageKey;
}[] = [
  { command: "bold", icon: Bold, label: "pages.notes.bold" },
  { command: "italic", icon: Italic, label: "pages.notes.italic" },
  { command: "strike", icon: Strikethrough, label: "pages.notes.strike" },
  { command: "code", icon: Code2, label: "pages.notes.inlineCode" },
  { command: "heading", icon: Heading3, label: "pages.notes.heading" },
  { command: "quote", icon: Quote, label: "pages.notes.quote" },
  { command: "bullets", icon: List, label: "pages.notes.bullets" },
  { command: "numbers", icon: ListOrdered, label: "pages.notes.numbers" },
  { command: "tasks", icon: ListTodo, label: "pages.notes.tasks" },
  { command: "codeBlock", icon: SquareCode, label: "pages.notes.codeBlock" },
  { command: "link", icon: Link2, label: "pages.notes.link" },
];

export function MarkdownToolbar({
  apply,
  undo,
  redo,
  canUndo,
  canRedo,
  preview,
  togglePreview,
  onSave,
  saving,
  dirty,
  disabled,
  onTidy,
  tidying = false,
  tidyByHand = false,
}: {
  apply: (command: MarkdownCommand) => void;
  undo: () => void;
  redo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  preview: boolean;
  togglePreview: () => void;
  onSave: () => void;
  saving: boolean;
  dirty: boolean;
  disabled?: boolean;
  /** "Tidy up with AI": a copy of the note beside it (nothing changes until it is kept). */
  onTidy?: () => void;
  tidying?: boolean;
  /** No model for this account: the same place opens the note's copy for another model (and its paste back). */
  tidyByHand?: boolean;
}) {
  return (
    <div
      role="toolbar"
      aria-label={t("pages.notes.toolbar")}
      className="flex flex-wrap items-center gap-0.5 border-b px-3 py-2"
    >
      {!preview &&
        commands.map(({ command, icon: Icon, label }) => (
          <Button
            key={command}
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t(label)}
            title={t(label)}
            disabled={disabled}
            onMouseDown={event => event.preventDefault()}
            onClick={() => apply(command)}
          >
            <Icon aria-hidden />
          </Button>
        ))}
      <div className="mx-1 h-5 w-px bg-border" aria-hidden />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t("pages.notes.undo")}
        title={t("pages.notes.undo")}
        disabled={preview || !canUndo}
        onClick={undo}
      >
        <Undo2 />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t("pages.notes.redo")}
        title={t("pages.notes.redo")}
        disabled={preview || !canRedo}
        onClick={redo}
      >
        <Redo2 />
      </Button>
      {onTidy && (tidyByHand ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onMouseDown={event => event.preventDefault()}
          onClick={onTidy}
        >
          <ClipboardCopy />
          {t("pages.notes.ai.byHandTitle")}
        </Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled || tidying}
          onMouseDown={event => event.preventDefault()}
          onClick={onTidy}
          title={t("pages.notes.ai.tidyTip")}
        >
          <Sparkles />
          {tidying ? t("pages.notes.ai.tidying") : t("pages.notes.ai.tidy")}
        </Button>
      ))}
      <Button
        type="button"
        size="sm"
        className="ml-auto"
        disabled={disabled || saving || !dirty}
        onMouseDown={event => event.preventDefault()}
        onClick={onSave}
        title={t("pages.notes.saveTip")}
      >
        <Save />
        {saving ? t("pages.notes.saving") : t("pages.notes.save")}
      </Button>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        aria-pressed={preview}
        onMouseDown={event => event.preventDefault()}
        onClick={togglePreview}
      >
        {preview ? <Pencil /> : <Eye />}
        {preview ? t("pages.notes.edit") : t("pages.notes.preview")}
      </Button>
    </div>
  );
}
