/** A service token's name (`pmsv_<name>_…`): 2..32 of a-z, 0-9 and -, starting with a letter. Pure, for any bundle. */
export const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
