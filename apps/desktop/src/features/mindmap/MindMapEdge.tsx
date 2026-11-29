import { BaseEdge, type EdgeProps, getBezierPath, Position } from '@xyflow/react';

/**
 * Half the 24px transparent handle hit area (#183). Pulling the endpoints back
 * inside the hit box keeps visible link lines starting at the source card's right
 * edge and arrowheads touching the target card's left border.
 */
const SOURCE_HANDLE_INSET_PX = 12;
const TARGET_HANDLE_INSET_PX = 11;

export function MindMapEdge({
  id,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  markerStart,
  markerEnd,
  style,
  label,
  labelStyle,
  labelShowBg,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
  interactionWidth,
}: EdgeProps) {
  const adjustedSourceX =
    sourcePosition === Position.Right ? sourceX - SOURCE_HANDLE_INSET_PX : sourceX;
  const adjustedTargetX =
    targetPosition === Position.Left ? targetX + TARGET_HANDLE_INSET_PX : targetX;

  const [path, labelX, labelY] = getBezierPath({
    sourceX: adjustedSourceX,
    sourceY,
    sourcePosition,
    targetX: adjustedTargetX,
    targetY,
    targetPosition,
  });

  return (
    <BaseEdge
      id={id}
      path={path}
      labelX={labelX}
      labelY={labelY}
      {...(markerStart !== undefined ? { markerStart } : {})}
      {...(markerEnd !== undefined ? { markerEnd } : {})}
      {...(style !== undefined ? { style } : {})}
      {...(label !== undefined ? { label } : {})}
      {...(labelStyle !== undefined ? { labelStyle } : {})}
      {...(labelShowBg !== undefined ? { labelShowBg } : {})}
      {...(labelBgStyle !== undefined ? { labelBgStyle } : {})}
      {...(labelBgPadding !== undefined ? { labelBgPadding } : {})}
      {...(labelBgBorderRadius !== undefined ? { labelBgBorderRadius } : {})}
      {...(interactionWidth !== undefined ? { interactionWidth } : {})}
    />
  );
}
