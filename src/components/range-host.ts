/** A range element (`<ds-range>`) as the components see it, with the optional `refresh()` they call after a change. */
export interface RangeHostRef extends HTMLElement {
  refresh?: () => Promise<void>;
}
