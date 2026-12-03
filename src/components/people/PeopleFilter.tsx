import { useMemo, useState } from "react";
import { Check, UserX, Users } from "lucide-react";
import { VirtualCommand } from "@/components/app/VirtualCommand";
import { Chip } from "@/components/app/Chip";
import { surfaceFace } from "@/components/app/surface";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useConnections } from "@/hooks/useConnections";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import type { CommandOption, CommandSection } from "@/lib/commandRows";
import { trpc } from "@/lib/trpc";
import { personKey, type PersonPick } from "@/lib/urlCodecs";
import type { PersonInfo } from "@/lib/peopleSelection";
import { cn } from "@/lib/utils";
import { isWorking } from "@contracts/sync";
import { t } from "@/i18n";

export type { PersonInfo };

/** Two letters of a name, for its round picture (trackers' own pictures are other sites': not loaded). */
const initials = (name: string) =>
  name
    .split(/[\s._@-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(w => w[0]?.toUpperCase() ?? "")
    .join("") || "?";

/** A person's round picture: their initials (the page loads no picture from a tracker's site). */
export function PersonFace({ name, nobody = false, className }: { name: string; nobody?: boolean; className?: string }) {
  return (
    <Avatar {...surfaceFace()} aria-hidden className={cn("size-6", className)}>
      <AvatarFallback className="bg-primary-soft text-2xs font-semibold text-primary-strong">
        {nobody ? <UserX className="size-3.5" aria-hidden /> : initials(name)}
      </AvatarFallback>
    </Avatar>
  );
}

type Entry =
  | { kind: "pick"; pick: PersonPick; name: string; handle: string | null; count: number | null; me: boolean }
  | { kind: "note"; text: string };

/** The connections a person can be picked on: trackers, with whether (and why not) they can show people's issues. */
function usePeopleConnections() {
  const list = (useConnections().data ?? []).filter(c => c.role === "tracker");
  return list.map(c => {
    const caps = c.capabilities;
    const can = !!caps && "people" in caps && caps.people === true;
    const label = c.label || c.name;
    const why = !can ? t("pages.board.people.unsupported", { provider: c.name }) : !isWorking(c.status) ? t("pages.board.people.notConnected", { connection: label }) : null;
    return { id: c.id, label, me: c.remoteAccountId, myName: c.displayName || t("pages.board.people.me"), why };
  });
}

/**
 * The list of people to pick, one section per connection: Me, No assignee, the people the catalogue
 * already knows (with how many of its issues they have), then those a search finds on the tracker
 * (debounced). Several at once: choosing one keeps the list open. A connection that can't show
 * people's issues is listed with the reason, its rows not chosen.
 */
function PeopleList({
  picked,
  onToggle,
  onLearn,
  size,
  listLabel,
}: {
  picked: readonly PersonPick[];
  onToggle: (p: PersonPick, info: PersonInfo) => void;
  onLearn: (p: PersonPick, info: PersonInfo) => void;
  size: "popover" | "dialog";
  listLabel?: string;
}) {
  const [query, setQuery] = useState("");
  const text = useDebouncedValue(query.trim(), 300);
  const conns = usePeopleConnections();
  const known = trpc.people.known.useQuery(undefined, { staleTime: 60_000 }).data;
  const searchable = conns.filter(c => c.why === null);
  const answers = trpc.useQueries(q => searchable.map(c => q.people.search({ connectionId: c.id, text }, { enabled: text.length >= 2, retry: false, staleTime: 60_000 })));
  const chosen = useMemo(() => new Set(picked.map(personKey)), [picked]);

  const { sections, entries } = useMemo(() => {
    const entries = new Map<string, Entry>();
    const sections: CommandSection[] = conns.map(c => {
      const options: CommandOption[] = [];
      const add = (e: Entry & { kind: "pick" }, keywords: string[], forceShow = false) => {
        const id = `p|${personKey(e.pick)}`;
        if (entries.has(id)) return;
        entries.set(id, e);
        options.push({ id, search: e.name, keywords: [...keywords, c.label], forceShow });
      };
      const note = (id: string, text: string) => {
        entries.set(id, { kind: "note", text });
        options.push({ id, search: text, forceShow: true, disabled: true });
      };
      if (c.why !== null) {
        note(`x|${c.id}`, c.why);
        return { id: String(c.id), heading: c.label, options };
      }
      add({ kind: "pick", pick: { connectionId: c.id, remoteId: c.me }, name: t("pages.board.people.me"), handle: null, count: null, me: true }, [c.myName]);
      add({ kind: "pick", pick: { connectionId: c.id, remoteId: null }, name: t("pages.board.people.noAssignee"), handle: null, count: null, me: false }, []);
      for (const k of known ?? []) {
        if (k.connectionId !== c.id || k.remoteId === c.me) continue;
        add({ kind: "pick", pick: { connectionId: c.id, remoteId: k.remoteId }, name: k.name, handle: null, count: k.count, me: false }, [k.remoteId]);
      }
      const answer = answers[searchable.indexOf(c)];
      if (text.length < 2) note(`s|${c.id}`, t("pages.board.people.searchOn", { connection: c.label }));
      else if (answer?.isPending) note(`s|${c.id}`, t("pages.board.people.searching", { connection: c.label }));
      else if (answer?.data?.failed) note(`s|${c.id}`, answer.data.failed);
      else if (answer?.data) {
        // The tracker matched them (e-mail, login): shown whatever the local filter says.
        const found = answer.data.items.filter(p => !p.isMe);
        for (const p of found) add({ kind: "pick", pick: { connectionId: c.id, remoteId: p.remoteId }, name: p.name, handle: p.handle, count: null, me: false }, [p.handle ?? ""], true);
        if (found.length === 0) note(`s|${c.id}`, t("pages.board.people.noneFound", { connection: c.label }));
      }
      return { id: String(c.id), heading: c.label, options };
    });
    return { sections, entries };
  }, [conns, known, answers, searchable, text]);

  return (
    <VirtualCommand
      size={size}
      autoFocus={size === "popover"}
      sections={sections}
      query={query}
      onQueryChange={setQuery}
      placeholder={t("pages.board.people.search")}
      label={listLabel ?? t("pages.board.people.listLabel")}
      renderHeading={s => <Chip className="normal-case">{s.heading}</Chip>}
      onSelect={id => {
        const e = id ? entries.get(id) : undefined;
        if (e?.kind !== "pick") return;
        const info = { name: e.me ? t("pages.board.people.me") : e.name, handle: e.handle };
        onLearn(e.pick, info);
        onToggle(e.pick, info);
      }}
      renderOption={o => {
        const e = entries.get(o.id);
        if (!e) return null;
        if (e.kind === "note") return <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{e.text}</span>;
        const on = chosen.has(personKey(e.pick));
        return (
          <>
            <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
              {on && <Check className="size-4 text-primary-strong" />}
            </span>
            <PersonFace name={e.name} nobody={e.pick.remoteId === null} />
            <span className="min-w-0 flex-1 truncate">
              {e.name}
              {e.handle && <span className="text-muted-foreground"> · {e.handle}</span>}
            </span>
            {e.count !== null && (
              <span className="text-caption tabular text-muted-foreground">
                <span className="sr-only">{t("pages.board.people.issueCount", { count: e.count })}</span>
                <span aria-hidden>{e.count}</span>
              </span>
            )}
            {on && <span className="sr-only">{t("pages.board.people.picked")}</span>}
          </>
        );
      }}
    />
  );
}

/** The trigger's words: "People", or "People · 2" with who in its accessible name. */
function triggerText(picked: readonly PersonPick[], names: ReadonlyMap<string, PersonInfo>) {
  const list = picked.map(p => names.get(personKey(p))?.name ?? (p.remoteId === null ? t("pages.board.people.noAssignee") : p.remoteId)).join(", ");
  return picked.length
    ? { text: t("pages.board.people.buttonActive", { count: picked.length }), label: t("pages.board.people.labelActive", { names: list }) }
    : { text: t("pages.board.people.button"), label: t("pages.board.people.label") };
}

type FilterProps = {
  picked: readonly PersonPick[];
  names: ReadonlyMap<string, PersonInfo>;
  onToggle: (p: PersonPick, info: PersonInfo) => void;
  onLearn: (p: PersonPick, info: PersonInfo) => void;
  /** The list's accessible name on this page (the Board's by default) */
  listLabel?: string;
  /** Everyone taken off at once: back to my own issues (shown only while someone is picked) */
  onClear: () => void;
};

/** "Show only mine" inside the picker: empties the selection and closes it. */
function ClearAll({ onClear, className }: { onClear: () => void; className?: string }) {
  return (
    <Button variant="ghost" size="sm" className={cn("coarse:min-h-touch", className)} onClick={onClear}>
      <UserX className="h-4 w-4" aria-hidden />
      {t("pages.board.people.clear")}
    </Button>
  );
}

/**
 * The People control (oversight) of the Board and the Issues list: an outline button, "People · N"
 * while some are picked, opening the list in a popover, or in a sheet (`sheet`: a phone).
 */
export function PeopleFilter({ sheet = false, narrow, ...props }: FilterProps & {
  sheet?: boolean;
  /**
   * In a full bar, the words give way to the icon and the count, so the button never adds a row to it: the
   * classes (container variants of that bar, written out whole for Tailwind) that hide the words and show the count.
   */
  narrow?: { text: string; count: string };
}) {
  const [open, setOpen] = useState(false);
  const { text, label } = triggerText(props.picked, props.names);
  const on = props.picked.length > 0;
  const trigger = (
    <Button variant="outline" aria-label={label} aria-expanded={open} className={cn(on && "border-primary-strong/40 bg-primary-soft text-primary-strong")} onClick={sheet ? () => setOpen(true) : undefined}>
      <Users className="h-4 w-4" aria-hidden />
      <span className={narrow?.text}>{text}</span>
      {narrow && on && <span aria-hidden className={cn("hidden tabular", narrow.count)}>{props.picked.length}</span>}
    </Button>
  );
  if (sheet)
    return (
      <>
        {trigger}
        <PeopleSheet open={open} onOpenChange={setOpen} {...props} />
      </>
    );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        {open && <PeopleList size="popover" picked={props.picked} onToggle={props.onToggle} onLearn={props.onLearn} listLabel={props.listLabel} />}
        {open && on && (
          <div className="flex justify-end border-t p-2">
            <ClearAll
              onClear={() => {
                props.onClear();
                setOpen(false);
              }}
            />
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** The same list in a sheet (a phone: from the header's ⋯), rows a touch high. */
export function PeopleSheet({ open, onOpenChange, ...props }: FilterProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="bottom" className="flex max-h-[85dvh] flex-col gap-0 p-0">
        <div className="px-4 pb-2 pt-4 pr-12">
          <SheetTitle>{t("pages.board.people.sheetTitle")}</SheetTitle>
          <SheetDescription>{t("pages.board.people.sheetDescription")}</SheetDescription>
        </div>
        {open && <PeopleList size="dialog" picked={props.picked} onToggle={props.onToggle} onLearn={props.onLearn} listLabel={props.listLabel} />}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t p-3">
          {props.picked.length > 0 && (
            <ClearAll
              className="mr-auto"
              onClear={() => {
                props.onClear();
                onOpenChange(false);
              }}
            />
          )}
          <Button onClick={() => onOpenChange(false)}>{t("pages.board.people.done")}</Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
