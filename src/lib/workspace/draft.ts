import type { Draft, ResolvedPlacement, ResolvedWorkspace, SuggestionPatch } from "@contracts/workspace/model";
import { randomUUID } from "@/lib/randomId";

export function draftFromWorkspace(workspace: ResolvedWorkspace, patches: readonly SuggestionPatch[], previous?: Draft | null): Draft {
  const reusable = previous?.baseRevision === workspace.sourceActiveRevision ? previous : null;
  return {
    draftId: reusable?.draftId ?? `draft_${randomUUID()}`,
    draftRevision: reusable ? reusable.draftRevision + 1 : 1,
    baseRevision: workspace.sourceActiveRevision,
    scope: workspace.scope,
    patches: [...(reusable?.patches ?? []), ...patches],
    status: "ready",
  };
}

export function visibilityPatch(workspace: ResolvedWorkspace, anchorId: string, visible: boolean): SuggestionPatch {
  return {
    patchId: `patch_${randomUUID()}`,
    patchSchemaVersion: 1,
    scope: workspace.scope,
    baseRevision: workspace.sourceActiveRevision,
    catalogVersion: workspace.catalogVersion,
    author: "user",
    provenance: {},
    intent: { kind: visible ? "keepVisible" : "reduce", status: "explicit", anchorId },
    operations: [{ type: "visibility", operationId: `op_${randomUUID()}`, anchorId, visible }],
    evidence: [],
    proposedConstraints: [],
  };
}

export function reorderPatch(workspace: ResolvedWorkspace, areaId: string, anchorIds: readonly string[]): SuggestionPatch {
  return {
    patchId: `patch_${randomUUID()}`,
    patchSchemaVersion: 1,
    scope: workspace.scope,
    baseRevision: workspace.sourceActiveRevision,
    catalogVersion: workspace.catalogVersion,
    author: "user",
    provenance: {},
    intent: { kind: "group", status: "explicit", areaId },
    operations: [{ type: "reorder", operationId: `op_${randomUUID()}`, areaId, anchorIds }],
    evidence: [],
    proposedConstraints: [],
  };
}

export function pinPatch(workspace: ResolvedWorkspace, anchorId: string, pinned: boolean): SuggestionPatch {
  return {
    patchId: `patch_${randomUUID()}`,
    patchSchemaVersion: 1,
    scope: workspace.scope,
    baseRevision: workspace.sourceActiveRevision,
    catalogVersion: workspace.catalogVersion,
    author: "user",
    provenance: {},
    intent: { kind: "keepVisible", status: "explicit", anchorId },
    operations: [{ type: "pin", operationId: `op_${randomUUID()}`, anchorId, pinned }],
    evidence: [],
    proposedConstraints: [],
  };
}

export function movePatch(workspace: ResolvedWorkspace, anchorId: string, toAreaId: string, order?: number): SuggestionPatch {
  return {
    patchId: `patch_${randomUUID()}`,
    patchSchemaVersion: 1,
    scope: workspace.scope,
    baseRevision: workspace.sourceActiveRevision,
    catalogVersion: workspace.catalogVersion,
    author: "user",
    provenance: {},
    intent: { kind: "group", status: "explicit", anchorId, areaId: toAreaId },
    operations: [{ type: "move", operationId: `op_${randomUUID()}`, anchorId, toAreaId, ...(order === undefined ? {} : { order }) }],
    evidence: [],
    proposedConstraints: [],
  };
}

export function variantPatch(workspace: ResolvedWorkspace, anchorId: string, variant: "compact" | "default" | "expanded"): SuggestionPatch {
  return {
    patchId: `patch_${randomUUID()}`,
    patchSchemaVersion: 1,
    scope: workspace.scope,
    baseRevision: workspace.sourceActiveRevision,
    catalogVersion: workspace.catalogVersion,
    author: "user",
    provenance: {},
    intent: { kind: "custom", status: "explicit", anchorId },
    operations: [{ type: "variant", operationId: `op_${randomUUID()}`, anchorId, variant }],
    evidence: [],
    proposedConstraints: [],
  };
}

/**
 * The suggestions left after "Add to draft": one added leaves the list (pressed again, it would add the
 * same change twice); one the draft refused stays, to add again.
 */
export function afterAdding<T extends { patch: { patchId: string } }>(suggestions: readonly T[], candidate: T, added: boolean): T[] {
  return added ? suggestions.filter(item => item.patch.patchId !== candidate.patch.patchId) : [...suggestions];
}

/** A block placed otherwise than in the layout applied: moved, reordered, shown or hidden, another variant, pinned or not. */
export function isChanged(placement: ResolvedPlacement, applied: readonly ResolvedPlacement[]): boolean {
  const before = applied.find(item => item.anchorId === placement.anchorId);
  return !before || before.areaId !== placement.areaId || before.order !== placement.order || before.visible !== placement.visible || before.variant !== placement.variant || before.pinned !== placement.pinned;
}
