/** A JSON value: the only shape AAS writes to logs, the `--json` envelope and signed records. */
export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json };
