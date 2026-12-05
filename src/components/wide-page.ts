// The reading passage (page 1 of a reading) uses most of the screen, past
// the student and account shells' narrow column. The page marks its root
// with WIDE_PAGE_ATTR, and the shell's header row and main column (inside
// a group/shell) widen while such a page is showing, so the logo still
// lines up with the page's left edge. Plain CSS (:has), so nothing waits
// on JavaScript, and no breakout margins that could scroll sideways.
export const WIDE_PAGE_ATTR = { "data-wide-page": "" } as const;

// 72rem: room for a ~85 character line at the passage's large type, plus
// the card's padding.
export const WIDE_PAGE_WIDTH = "group-has-[[data-wide-page]]/shell:max-w-6xl";
