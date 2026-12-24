import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  MODEL_PROVIDER_PRESETS,
  type ModelProviderPreset,
} from "@/lib/model-settings/presets";
import { cn } from "@/lib/utils";

export function ModelProviderPresetPicker({
  activePresetId,
  onSelect,
  disabled = false,
  align = "center",
  collapsible = false,
  testIdPrefix = "model-preset",
  className,
}: {
  activePresetId?: string;
  onSelect: (preset: ModelProviderPreset) => void;
  disabled?: boolean;
  align?: "start" | "center";
  /** When true, shows featured presets initially with an inline expand toggle for the rest. */
  collapsible?: boolean;
  testIdPrefix?: string;
  className?: string;
}) {
  const activeIsExtra = Boolean(
    activePresetId &&
      MODEL_PROVIDER_PRESETS.some(
        (preset) => preset.id === activePresetId && !preset.featured,
      ),
  );
  const [expanded, setExpanded] = useState(false);
  const showAll = !collapsible || expanded || activeIsExtra;

  const visiblePresets = showAll
    ? MODEL_PROVIDER_PRESETS
    : MODEL_PROVIDER_PRESETS.filter((preset) => preset.featured);
  const hiddenCount = MODEL_PROVIDER_PRESETS.length - visiblePresets.length;
  const activePreset = MODEL_PROVIDER_PRESETS.find(
    (preset) => preset.id === activePresetId,
  );

  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        align === "center" ? "items-center" : "items-start",
        className,
      )}
    >
      <div
        className={cn(
          "flex flex-wrap items-center gap-2",
          align === "center" ? "justify-center" : "justify-start",
        )}
        data-testid={`${testIdPrefix}-list`}
      >
        {visiblePresets.map((preset) => {
          const selected = activePresetId === preset.id;
          return (
            <Button
              aria-pressed={selected}
              className="rounded-full"
              data-testid={`${testIdPrefix}-${preset.id}`}
              disabled={disabled}
              key={preset.id}
              onClick={() => onSelect(preset)}
              size="sm"
              title={preset.description}
              type="button"
              variant={selected ? "default" : "outline"}
            >
              {preset.label}
            </Button>
          );
        })}
        {collapsible && hiddenCount > 0 ? (
          <Button
            className="rounded-full text-muted-foreground"
            data-testid={`${testIdPrefix}-expand`}
            disabled={disabled}
            onClick={() => setExpanded(true)}
            size="sm"
            type="button"
            variant="ghost"
          >
            {`更多服务商 (+${hiddenCount})`}
          </Button>
        ) : null}
      </div>
      {activePreset?.description ? (
        <p
          className="max-w-lg text-center text-muted-foreground text-xs leading-relaxed"
          data-testid={`${testIdPrefix}-description`}
        >
          {activePreset.description}
        </p>
      ) : null}
    </div>
  );
}
