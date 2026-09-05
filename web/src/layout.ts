/* Panel geometry: the single source of truth for the stylesheet (published as
   CSS variables on the root) and for the map's fit paddings. The worklist
   narrows when a detail panel opens beside it, so the map strip between the
   two can still hold a route. MapLibre will not zoom out past "the world
   covers the viewport height", so a strip much narrower than the screen is
   tall cannot show a global network at any zoom. */

export interface PanelGeometry {
  left: number;
  /** The detail panel's width when one is open. */
  right: number;
  /** The panels take the whole width: no map strip is left to fit into. */
  mapHidden: boolean;
}

/** Below this the worklist takes the full width and the detail slides over it. */
const NARROW = 1100;

const clamp = (low: number, value: number, high: number) => Math.min(high, Math.max(low, value));

export function panelGeometry(viewportWidth: number, detailOpen: boolean): PanelGeometry {
  if (viewportWidth <= NARROW) {
    return { left: viewportWidth, right: Math.min(540, viewportWidth), mapHidden: true };
  }
  return {
    left: Math.round(
      detailOpen ? clamp(460, 0.3 * viewportWidth, 560) : clamp(600, 0.44 * viewportWidth, 900),
    ),
    right: Math.round(clamp(430, 0.27 * viewportWidth, 540)),
    mapHidden: false,
  };
}

/** Write the geometry onto the root element for the stylesheet to consume. */
export function applyPanelGeometry(geometry: PanelGeometry): void {
  const style = document.documentElement.style;
  style.setProperty("--lp", `${geometry.left}px`);
  style.setProperty("--rp", `${geometry.right}px`);
}
