import { Layers, Search } from "lucide-react";
import { useBuckets } from "@/hooks/useBuckets";
import { SegmentedControl } from "@/components/app/SegmentedControl";
import { Input } from "@/components/ui/input";
import { PageToolbar } from "@/components/app/PageToolbar";
import { t } from "@/i18n";

/**
 * What Timesheet and Report count (D9): this device's bucket, or All; and a
 * search in the query language over the worklogs' issues. The page's toolbar:
 * it sticks under the header (it drives the page), inset like the page's own text.
 */
export function ViewScope({
  all,
  onAll,
  search,
  onSearch,
  unsupported = [],
}: {
  all: boolean;
  onAll: (all: boolean) => void;
  search: string;
  onSearch: (search: string) => void;
  /** Terms of the search the server couldn't apply */
  unsupported?: string[];
}) {
  const { active } = useBuckets();
  return (
    <PageToolbar label={t("ui.viewScope.searchLabel")}>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {active && (
          // A choice of one (this bucket or all): a toggle group of connected parts (§4.6), not loose chips.
          <SegmentedControl
            label={t("ui.viewScope.label")}
            value={all ? "all" : "bucket"}
            onChange={v => onAll(v === "all")}
            options={[
              { value: "bucket", label: active.name, icon: Layers },
              { value: "all", label: t("ui.viewScope.all") },
            ]}
          />
        )}
        <div className="relative min-w-48 flex-1 sm:max-w-80">
          <Search className="absolute left-2.5 top-2 h-4 w-4 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            className="h-8 pl-8"
            value={search}
            onChange={e => onSearch(e.target.value)}
            placeholder={t("ui.viewScope.searchPlaceholder")}
            aria-label={t("ui.viewScope.searchLabel")}
          />
        </div>
      </div>
      {unsupported.length > 0 && (
        <p role="status" className="basis-full text-caption text-muted-foreground">
          {t("views.issues.filters.queryUnsupported", { terms: unsupported.join(" ") })}
        </p>
      )}
    </PageToolbar>
  );
}
