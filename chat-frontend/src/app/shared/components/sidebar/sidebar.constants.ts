export const ZARD_SIDEBAR_COOKIE_NAME = 'sidebar_state';
export const ZARD_SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;
/**
 * The expanded rail. Local patch: the vendor value is a fixed `16rem`, which is
 * too wide once the window is at its 800px floor beside a public room list. The
 * community actually reads this value through `--sidebar-width` on the provider,
 * which is where the responsive `clamp()` lives — this constant is what the
 * vendor component falls back to and what the mobile drawer is derived from.
 */
export const ZARD_SIDEBAR_WIDTH = '16rem';
export const ZARD_SIDEBAR_WIDTH_MOBILE = '18rem';
export const ZARD_SIDEBAR_WIDTH_ICON = '3rem';
export const ZARD_SIDEBAR_KEYBOARD_SHORTCUT = 'b';
/**
 * Talk is a desktop-only Tauri app, so there is no narrow viewport to fall back
 * to. A breakpoint that can never match keeps the sidebar rendering in-page at
 * every width instead of switching to the drawer branch of `z-sidebar`.
 *
 * NOTE: this is a local patch to CLI-installed source. Re-running
 * `npx zard-cli add sidebar --overwrite` restores the upstream value.
 */
export const ZARD_SIDEBAR_MOBILE_BREAKPOINT = '(max-width: 0px)';
