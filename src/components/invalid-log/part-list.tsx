import { Button } from "@heroui/react";

import { formatDuration } from "@/common/utils/time";

export default function PartList({
  parts,
  onSelect,
  current,
}: {
  parts: ReplacementCandidate[];
  onSelect: (part: ReplacementCandidate) => void;
  current?: string;
}) {
  return (
    <>
      {parts.map(p => (
        <Button
          key={p.cid}
          color={current === p.cid ? "primary" : "default"}
          aria-pressed={current === p.cid}
          variant="flat"
          className="h-auto min-h-11 shrink-0 justify-start gap-3 py-3"
          onPress={() => onSelect(p)}
        >
          <span className="text-foreground-500">P{p.page}</span>
          <span className="min-w-0 flex-1 text-left [overflow-wrap:anywhere] whitespace-normal">{p.partTitle}</span>
          <span className="text-foreground-500">{formatDuration(p.duration)}</span>
        </Button>
      ))}
    </>
  );
}
