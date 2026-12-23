import { t, withoutPlaceholders, type MessageKey } from "../i18n";
import { CATALOG_V1 } from "./catalogV1";

// Catalogue names for people (the Workspace page, the FlowMap picture): never an internal id,
// a name that speaks of the tracker with the generic word unless one is given.

/** An area by its name in the user's language. */
export const areaLabel = (areaId: string): string =>
  t(`settings.categories.workspace.areaNames.${areaId.replace(/[.-]/g, "_")}` as MessageKey);

/** A catalogued control by the name its button carries. */
export function controlLabel(controlId: string): string {
  const control = CATALOG_V1.controls.find(item => item.id === controlId);
  // Some name a button of one issue or count ("Start timer {key}"): the control, not that use.
  return control ? withoutPlaceholders(t(control.accessibility.labelKey as MessageKey, { provider: t("common.tracker") })) : controlId;
}

/** A block by its name; a name that speaks of the tracker gets `provider` (the generic word when not given). */
export function anchorLabel(anchorId: string, vars: { provider?: string } = {}): string {
  const anchor = CATALOG_V1.anchors.find(item => item.id === anchorId);
  return anchor ? t(anchor.accessibility.labelKey as MessageKey, { provider: vars.provider ?? t("common.tracker") }) : anchorId;
}
