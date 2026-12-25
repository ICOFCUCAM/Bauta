// @ts-check
// Browser storage keys shared by pages and the shell. Kept out of the pages so the shell can use
// them (sign-out erases the SQL keys) without loading the page's code.

export const SQL_DRAFT_KEY = 'bauta.studio.sql';
export const SQL_TABS_KEY = 'bauta.studio.sql.tabs';
export const SQL_HISTORY_KEY = 'bauta.studio.sql.history';

/** Storage keys that may hold queries: erased at sign-out. */
export const SQL_STORAGE_KEYS = [SQL_DRAFT_KEY, SQL_TABS_KEY, SQL_HISTORY_KEY];
