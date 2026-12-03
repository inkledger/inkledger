import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useConnections } from "@/hooks/useConnections";
import { useMayOversee } from "@/hooks/useMayOversee";
import { toastError } from "@/lib/errorText";
import { arrival, parsePeople, peopleSelection, type PersonInfo } from "@/lib/peopleSelection";
import { trpc } from "@/lib/trpc";
import { people, personKey, type PersonPick } from "@/lib/urlCodecs";
import { t } from "@/i18n";

const serverSnapshot = () => "";

/**
 * The People filter's state on a page (oversight: the Board, the Issues list), from its URL's "who":
 * the people picked (those on connections gone since left out), "Me" told apart from the others, the
 * others' issues read live (people.issues, one cache entry shared by both pages), their names, and the
 * ways to change the selection. The selection follows the user between pages for the tab's session
 * (lib/peopleSelection): a URL naming no one starts from it, and every change is written to both.
 */
export function usePeoplePicks(urlWho: readonly PersonPick[], setWho: (who: readonly PersonPick[]) => void) {
  const utils = trpc.useUtils();
  const mayOversee = useMayOversee();
  const connectionsData = useConnections().data;
  const connections = useMemo(() => connectionsData ?? [], [connectionsData]);
  // The server renders none (no session storage there); the client then reads the tab's.
  const remembered = useSyncExternalStore(peopleSelection.subscribe, peopleSelection.get, serverSnapshot);
  const rememberedNames = useSyncExternalStore(peopleSelection.subscribe, peopleSelection.names, () => EMPTY);
  const urlKey = people.format(urlWho);
  const now = arrival(urlKey, remembered, mayOversee);
  // A URL naming no one takes the remembered people (replacing its entry: Back is not one step longer).
  useEffect(() => {
    if (now.act === "seed") setWho(parsePeople(now.show));
    else if (now.act === "remember") peopleSelection.set(parsePeople(now.show));
    // setWho is the page's URL writer: the effect follows what is shown and remembered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now.act, now.show]);
  const shown = useMemo(() => parsePeople(now.show), [now.show]);
  // A pick on a connection that is gone (archived since the link was saved) is left out, never sent.
  const picks = useMemo(
    () => (connectionsData ? shown.filter(p => connectionsData.some(c => c.id === p.connectionId && c.role === "tracker")) : shown),
    [shown, connectionsData]
  );
  const on = picks.length > 0;
  const isMePick = (p: PersonPick) => p.remoteId !== null && p.remoteId === connections.find(c => c.id === p.connectionId)?.remoteAccountId;
  const mineOn = new Set(picks.filter(isMePick).map(p => p.connectionId));
  const others = picks.filter(p => !isMePick(p)).map(p => ({ connectionId: p.connectionId, remoteId: p.remoteId }));
  const input = { who: others };
  const remote = trpc.people.issues.useQuery(input, { enabled: others.length > 0 && connectionsData !== undefined, staleTime: 90_000, placeholderData: prev => prev, retry: false });
  const known = trpc.people.known.useQuery(undefined, { enabled: on, staleTime: 60_000 }).data;
  // Each person's name: the catalogue's, their issues' assignee, what the picker learnt (this page or another).
  const names = useMemo(() => {
    const m = new Map<string, PersonInfo>();
    for (const k of known ?? []) m.set(personKey(k), { name: k.name, handle: null });
    for (const g of remote.data?.groups ?? [])
      for (const c of g.cards) for (const who of c.picked) if (who !== null && c.assignee?.remoteId === who) m.set(personKey({ connectionId: g.connectionId, remoteId: who }), { name: c.assignee.name, handle: null });
    for (const [k, v] of rememberedNames) m.set(k, v);
    for (const p of picks) {
      if (p.remoteId === null) m.set(personKey(p), { name: t("pages.board.people.noAssignee"), handle: null });
      else if (isMePick(p)) m.set(personKey(p), { name: t("pages.board.people.me"), handle: null });
    }
    return m;
    // isMePick reads connections, listed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, remote.data, rememberedNames, picks, connections]);
  const nameOf = (p: PersonPick) => names.get(personKey(p))?.name ?? p.remoteId ?? t("pages.board.people.noAssignee");
  /** A new selection: in the URL and remembered for the other pages, in one step. */
  const choose = (who: readonly PersonPick[]) => {
    peopleSelection.set(who);
    setWho(who);
  };
  const toggle = (p: PersonPick) => {
    const k = personKey(p);
    choose(picks.some(x => personKey(x) === k) ? picks.filter(x => personKey(x) !== k) : [...picks, p]);
  };
  const learn = (p: PersonPick, info: PersonInfo) => peopleSelection.learn(p, info);
  const [refreshing, setRefreshing] = useState(false);
  /** Read their issues again now (the server's kept lists too). */
  const refresh = async () => {
    if (others.length === 0) return;
    setRefreshing(true);
    try {
      utils.people.issues.setData(input, await utils.client.people.issues.query({ ...input, fresh: true }));
    } catch (e) {
      toastError(e);
    } finally {
      setRefreshing(false);
    }
  };
  return { mayOversee, picks, on, isMePick, mineOn, others, input, remote, names, nameOf, toggle, clear: () => choose([]), learn, refresh, refreshing };
}

const EMPTY: ReadonlyMap<string, PersonInfo> = new Map();

export type PeoplePicks = ReturnType<typeof usePeoplePicks>;
